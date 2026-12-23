// Test tích hợp với MongoDB thật: index unique một phần, lỗi trùng khóa, upsert, $min, phân trang.
// Cần `docker compose up -d`; không kết nối được thì cả file tự bỏ qua.
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { MongoNetworkError } from 'mongodb';
import type { WorkDayDoc } from '../src/db/client.ts';
import { createLogger } from '../src/lib/logger.ts';
import { RateLimiter } from '../src/lib/rateLimit.ts';
import * as R from '../src/openapi/responses.ts';
import { REFRESH_REUSE_GRACE_MS } from '../src/services/sessions.ts';
import { openTestDb, SKIP_REASON, type TestDb } from './db.ts';
import { createFakeIdp } from './fakeIdp.ts';
import { config, json, startTestServer } from './helpers.ts';

const testDb = await openTestDb();
const idp = await createFakeIdp();
const skip = testDb ? false : SKIP_REASON;

const hours8 = { x1: 8, x1_5: 0, x2: 0, x2_5: 0, x3: 0 };
const iso = (s: string) => new Date(s).toISOString();

describe('Tích hợp MongoDB', { skip }, () => {
  let db: TestDb;
  let t: Awaited<ReturnType<typeof startTestServer>>;
  // Giới hạn đăng nhập cao: các test phiên gọi refresh/logout nhiều lần
  const limiters = {
    global: new RateLimiter(10_000, 60_000),
    auth: new RateLimiter(10_000, 60_000),
    admin: new RateLimiter(10_000, 60_000),
  };

  before(async () => {
    db = testDb!;
    t = await startTestServer({
      // Giới hạn body như mặc định khi chạy thật, để gửi được gói sync lớn
      config: { ...config, bodyLimitBytes: 512_000 },
      cols: db.cols, withTransaction: db.withTransaction, limiters, idTokens: idp.verifier,
    });
  });
  after(async () => {
    await t?.close();
    for (const l of Object.values(limiters)) l.close();
    await db?.close();
  });

  /** Tạo người dùng thẳng trong database rồi cấp token, không đi qua route đăng nhập. */
  async function newUser(extra: Record<string, unknown> = {}) {
    const id = randomUUID();
    await db.cols.users.insertOne({ _id: id, name: 'Test', provider: 'dev', providerId: id, role: 'user', createdAt: new Date(), ...extra });
    const { accessToken } = await t.deps.auth.issue(id);
    return { id, token: accessToken };
  }

  const call = async (method: string, path: string, token?: string, body?: unknown) => {
    const res = await fetch(`${t.base}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: res.status === 204 ? null : await json(res) };
  };

  const sync = (token: string, body: Record<string, unknown>) =>
    call('POST', '/v1/sync', token, { since: null, workDays: [], ...body });

  const jobChange = (id: string, updatedAt: string, deletedAt: string | null = null) => ({
    id,
    data: { name: 'Nhà máy A', hourlyWage: 10_320, companySize: '5plus', updatedAt },
    deletedAt,
  });

  const dayChange = (id: string, jobId: string, date: string, updatedAt: string, deletedAt: string | null = null) => ({
    id,
    data: { jobId, date, hours: hours8, allowance: 0, wageSnapshot: 10_320, updatedAt },
    deletedAt,
  });

  const weeklyChange = (id: string, jobId: string, updatedAt: string, deletedAt: string | null = null, amount = 30_960) => ({
    id,
    data: { jobId, weekStart: '2026-11-16', amount, updatedAt },
    deletedAt,
  });

  describe('Nơi làm việc', () => {
    test('người dùng mới chưa có nơi làm nào', async () => {
      const u = await newUser();
      const res = await call('GET', '/v1/jobs', u.token);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.items, []);
    });

    test('POST /v1/jobs: app tự tạo id, id trùng trả 409 job_exists, không gửi id thì server tạo', async () => {
      const u = await newUser();
      const id = randomUUID();
      const input = { name: 'Nhà máy A', hourlyWage: 10_320, companySize: '5plus' };

      const first = await call('POST', '/v1/jobs', u.token, { ...input, id });
      assert.equal(first.status, 201);
      assert.equal(first.body.id, id);

      const dup = await call('POST', '/v1/jobs', u.token, { ...input, id });
      assert.equal(dup.status, 409);
      assert.equal(dup.body.error.code, 'job_exists');

      const other = await newUser();
      assert.equal((await call('POST', '/v1/jobs', other.token, { ...input, id })).status, 409);

      const auto = await call('POST', '/v1/jobs', u.token, input);
      assert.equal(auto.status, 201);
      assert.match(auto.body.id, /^[0-9a-f-]{36}$/);
      assert.notEqual(auto.body.id, id);
    });
  });

  describe('Đăng nhập dev', () => {
    test('người dùng mới có role user và firstSeenAt, bỏ qua role client gửi', async () => {
      const name = `dev-${randomUUID().slice(0, 8)}`;
      const res = await call('POST', '/v1/auth/dev-login', undefined, { name, role: 'admin' });
      assert.equal(res.status, 200);
      const user = await db.cols.users.findOne({ _id: res.body.user.id });
      assert.equal(user?.role, 'user');
      assert.ok(user?.firstSeenAt instanceof Date);
    });
  });

  describe('Phiên đăng nhập', () => {
    const devLogin = async (name: string) => (await call('POST', '/v1/auth/dev-login', undefined, { name })).body;
    const refresh = (refreshToken: string) => call('POST', '/v1/auth/refresh', undefined, { refreshToken });
    const logout = (body: unknown) => call('POST', '/v1/auth/logout', undefined, body);
    const uniqueName = () => `dev-${randomUUID().slice(0, 8)}`;
    /** Giả lập thời gian trôi: lùi mốc xoay vòng của các phiên đã dùng */
    const ageSessions = (userId: string, ms: number) =>
      db.cols.sessions.updateMany({ userId, rotatedAt: { $ne: null } }, { $set: { rotatedAt: new Date(Date.now() - ms) } });

    test('collection sessions có index TTL và index theo người dùng', async () => {
      const names = (await db.cols.sessions.indexes()).map((i) => i.name);
      assert.ok(names.includes('ttl_expires'));
      assert.ok(names.includes('user_sessions'));
    });

    test('xoay vòng: refresh liên tiếp đều được, token cũ quá hạn gửi lại bị từ chối', async () => {
      const login = await devLogin(uniqueName());
      const a = login.refreshToken;
      const r1 = await refresh(a);
      assert.equal(r1.status, 200);
      const r2 = await refresh(r1.body.refreshToken);
      assert.equal(r2.status, 200);
      assert.equal(Object.keys(r2.body).sort().join(), 'accessToken,expiresIn,refreshToken');
      await ageSessions(login.user.id, REFRESH_REUSE_GRACE_MS + 1_000);
      assert.equal((await refresh(a)).status, 401);
    });

    test('app không nhận được phản hồi refresh: gửi lại token cũ ngay thì được cặp mới, máy khác không bị đăng xuất', async () => {
      const name = uniqueName();
      const phone = await devLogin(name);
      const tablet = await devLogin(name);
      assert.equal((await refresh(phone.refreshToken)).status, 200); // coi như phản hồi này bị mất
      await ageSessions(phone.user.id, REFRESH_REUSE_GRACE_MS - 10_000);

      const retry = await refresh(phone.refreshToken);
      assert.equal(retry.status, 200);
      assert.equal((await call('GET', '/v1/me', retry.body.accessToken)).status, 200);
      assert.equal((await refresh(retry.body.refreshToken)).status, 200);
      assert.equal((await refresh(tablet.refreshToken)).status, 200);
    });

    test('hai lệnh refresh song song cùng một token đều được, không ai bị đăng xuất', async () => {
      const login = await devLogin(uniqueName());
      const [r1, r2] = await Promise.all([refresh(login.refreshToken), refresh(login.refreshToken)]);
      assert.deepEqual([r1.status, r2.status], [200, 200]);
      assert.equal((await refresh(r1.body.refreshToken)).status, 200);
      assert.equal((await refresh(r2.body.refreshToken)).status, 200);
    });

    test('dùng lại token đã xoay vòng sau thời gian cho phép thì thu hồi mọi phiên, kể cả token mới', async () => {
      const login = await devLogin(uniqueName());
      const b = (await refresh(login.refreshToken)).body.refreshToken;
      await ageSessions(login.user.id, REFRESH_REUSE_GRACE_MS + 1_000);
      const reuse = await refresh(login.refreshToken);
      assert.equal(reuse.status, 401);
      assert.equal(reuse.body.error.code, 'invalid_token');
      assert.equal((await refresh(b)).status, 401);
      assert.equal(await db.cols.sessions.countDocuments({ userId: login.user.id }), 0);
    });

    test('refresh token không có phiên thì bị từ chối', async () => {
      const u = await newUser();
      const { refreshToken } = await t.deps.auth.issue(u.id);
      const res = await refresh(refreshToken);
      assert.equal(res.status, 401);
      assert.equal(res.body.error.code, 'invalid_token');
    });

    test('đăng xuất máy A không ảnh hưởng máy B; token hỏng vẫn 204; thiếu token là 422', async () => {
      const name = uniqueName();
      const onA = (await devLogin(name)).refreshToken;
      const onB = (await devLogin(name)).refreshToken;
      assert.equal((await logout({ refreshToken: onA })).status, 204);
      assert.equal((await refresh(onA)).status, 401);
      assert.equal((await refresh(onB)).status, 200);

      assert.equal((await logout({ refreshToken: 'xxxxxxxxxxxx' })).status, 204);
      assert.equal((await logout({ refreshToken: onA })).status, 204);
      const missing = await logout({});
      assert.equal(missing.status, 422);
      assert.equal(missing.body.error.code, 'validation_failed');
    });

    test('xóa tài khoản xóa luôn các phiên, refresh token cũ bị từ chối', async () => {
      const login = await devLogin(uniqueName());
      assert.equal((await call('DELETE', '/v1/me', login.accessToken)).status, 204);
      assert.equal(await db.cols.sessions.countDocuments({ userId: login.user.id }), 0);
      assert.equal((await refresh(login.refreshToken)).status, 401);
    });

    test('xóa tài khoản lỗi giữa chừng thì transaction hoàn tác, không còn dữ liệu sót một nửa', async () => {
      const u = await newUser();
      const now = new Date();
      await db.cols.jobs.insertOne({
        _id: randomUUID(), userId: u.id, name: 'A', hourlyWage: 10320, companySize: '5plus',
        createdAt: now, updatedAt: now, deletedAt: null, serverUpdatedAt: now,
      });
      await assert.rejects(
        db.withTransaction(async (session) => {
          await db.cols.jobs.deleteMany({ userId: u.id }, { session });
          throw new Error('lỗi giả giữa chừng');
        }),
        /lỗi giả giữa chừng/,
      );
      assert.equal(await db.cols.jobs.countDocuments({ userId: u.id }), 1);
      assert.equal(await db.cols.users.countDocuments({ _id: u.id }), 1);
    });

    test('xóa tài khoản qua transaction thật xóa hết dữ liệu', async () => {
      const u = await newUser();
      const now = new Date();
      await db.cols.jobs.insertOne({
        _id: randomUUID(), userId: u.id, name: 'A', hourlyWage: 10320, companySize: '5plus',
        createdAt: now, updatedAt: now, deletedAt: null, serverUpdatedAt: now,
      });
      assert.equal((await call('DELETE', '/v1/me', u.token)).status, 204);
      assert.equal(await db.cols.jobs.countDocuments({ userId: u.id }), 0);
      assert.equal(await db.cols.users.countDocuments({ _id: u.id }), 0);
    });
  });

  describe('Đăng nhập Apple, Google', () => {
    const login = (provider: string, body: unknown) => call('POST', `/v1/auth/${provider}`, undefined, body);

    test('Google lần đầu tạo người dùng, lần sau trả cùng id; token dùng được và refresh được', async () => {
      const sub = `g-${randomUUID()}`;
      const first = await login('google', { idToken: await idp.sign('google', { sub, name: 'Lan', email: 'lan@example.com' }) });
      assert.equal(first.status, 200);
      assert.equal(first.body.user.name, 'Lan');

      const again = await login('google', { idToken: await idp.sign('google', { sub, name: 'Tên khác' }) });
      assert.equal(again.body.user.id, first.body.user.id);
      assert.equal(again.body.user.name, 'Lan');
      assert.equal(await db.cols.users.countDocuments({ provider: 'google', providerId: sub }), 1);

      assert.equal((await call('GET', '/v1/jobs', first.body.accessToken)).status, 200);
      assert.equal((await call('POST', '/v1/auth/refresh', undefined, { refreshToken: first.body.refreshToken })).status, 200);
    });

    test('người dùng mới có role user, firstSeenAt, không lưu email', async () => {
      const sub = `g-${randomUUID()}`;
      const res = await login('google', { idToken: await idp.sign('google', { sub, email: 'x@example.com' }) });
      const user = await db.cols.users.findOne({ _id: res.body.user.id });
      assert.equal(user?.role, 'user');
      assert.ok(user?.firstSeenAt instanceof Date);
      assert.equal(JSON.stringify(user).includes('example.com'), false);
    });

    test('Apple không có tên thì là "Người dùng"; tên app gửi lên được ưu tiên', async () => {
      const noName = await login('apple', { idToken: await idp.sign('apple', { sub: `a-${randomUUID()}` }) });
      assert.equal(noName.body.user.name, 'Người dùng');
      const withName = await login('apple', { idToken: await idp.sign('apple', { sub: `a-${randomUUID()}` }), name: ' Minh ' });
      assert.equal(withName.body.user.name, 'Minh');
    });

    test('token sai, token Google gửi tới route Apple, thiếu id token', async () => {
      const bad = await login('google', { idToken: 'x'.repeat(40) });
      assert.equal(bad.status, 401);
      assert.equal(bad.body.error.code, 'invalid_id_token');

      const cross = await login('apple', { idToken: await idp.sign('google') });
      assert.equal(cross.status, 401);
      assert.equal(cross.body.error.code, 'invalid_id_token');

      const missing = await login('google', {});
      assert.equal(missing.status, 422);
      assert.equal(missing.body.error.code, 'validation_failed');
    });

    test('nhà cung cấp chưa cấu hình trả 503', async () => {
      const plain = await startTestServer({ cols: db.cols });
      try {
        const res = await fetch(`${plain.base}/v1/auth/apple`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ idToken: await idp.sign('apple') }),
        });
        assert.equal(res.status, 503);
        assert.equal((await json(res)).error.code, 'provider_not_configured');
      } finally {
        await plain.close();
      }
    });
  });

  describe('Đồng bộ 주휴수당', () => {
    test('nơi làm mới và 주휴수당 cùng gói, có trong tổng tháng', async () => {
      const u = await newUser();
      const jobId = randomUUID();
      const weeklyId = randomUUID();
      const res = await sync(u.token, {
        jobs: [jobChange(jobId, iso('2026-11-01'))],
        weeklyHolidayPays: [weeklyChange(weeklyId, jobId, iso('2026-11-22T10:00:00Z'))],
      });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.jobResults, [{ id: jobId, status: 'applied' }]);
      assert.deepEqual(res.body.weeklyHolidayPayResults, [{ id: weeklyId, status: 'applied' }]);
      assert.equal(res.body.weeklyHolidayPays.length, 1);
      assert.equal(res.body.weeklyHolidayPays[0].amount, 30_960);

      const month = await call('GET', '/v1/work-days?month=2026-11', u.token);
      assert.equal(month.body.summary.weeklyHolidayPay, 30_960);
    });

    test('bản cũ hơn là stale, trùng tuần là duplicate_week, xác nhận lại được sau khi xóa', async () => {
      const u = await newUser();
      const jobId = randomUUID();
      const a = randomUUID();
      const b = randomUUID();
      await sync(u.token, { jobs: [jobChange(jobId, iso('2026-11-01'))], weeklyHolidayPays: [weeklyChange(a, jobId, iso('2026-11-22T10:00:00Z'))] });

      const stale = await sync(u.token, { weeklyHolidayPays: [weeklyChange(a, jobId, iso('2026-11-22T09:00:00Z'), null, 1)] });
      assert.deepEqual(stale.body.weeklyHolidayPayResults, [{ id: a, status: 'stale' }]);
      assert.equal((await db.cols.weeklyHolidayPays.findOne({ _id: a }))?.amount, 30_960);

      const dup = await sync(u.token, { weeklyHolidayPays: [weeklyChange(b, jobId, iso('2026-11-22T11:00:00Z'))] });
      assert.deepEqual(dup.body.weeklyHolidayPayResults, [{ id: b, status: 'rejected', code: 'duplicate_week' }]);

      const again = await sync(u.token, {
        weeklyHolidayPays: [
          weeklyChange(a, jobId, iso('2026-11-22T12:00:00Z'), iso('2026-11-22T12:00:00Z')),
          weeklyChange(b, jobId, iso('2026-11-22T12:01:00Z')),
        ],
      });
      assert.deepEqual(again.body.weeklyHolidayPayResults, [
        { id: a, status: 'applied' },
        { id: b, status: 'applied' },
      ]);
    });

    test('nơi làm không thuộc người dùng thì unknown_job; gói kiểu cũ trả mảng rỗng', async () => {
      const u = await newUser();
      const id = randomUUID();
      const res = await sync(u.token, { weeklyHolidayPays: [weeklyChange(id, randomUUID(), iso('2026-11-22'))] });
      assert.deepEqual(res.body.weeklyHolidayPayResults, [{ id, status: 'rejected', code: 'unknown_job' }]);

      const old = await call('POST', '/v1/sync', u.token, { since: null, workDays: [] });
      assert.equal(old.status, 200);
      assert.deepEqual(old.body.weeklyHolidayPayResults, []);
    });
  });

  describe('Đồng bộ trên MongoDB thật', () => {
    test('firstOpenAt: giữ giá trị sớm nhất, không nhận thời điểm ở tương lai', async () => {
      const reinstall = await newUser({ firstSeenAt: new Date('2026-03-01T00:00:00Z') });
      const r1 = await sync(reinstall.token, { firstOpenAt: iso('2026-09-01') });
      assert.equal(r1.body.firstOpenAt, iso('2026-03-01'));

      const future = await newUser();
      const before = Date.now();
      const r2 = await sync(future.token, { firstOpenAt: iso('2099-01-01') });
      const saved = (await db.cols.users.findOne({ _id: future.id }))?.firstSeenAt;
      assert.ok(saved && saved.getTime() >= before && saved.getTime() <= Date.now());
      assert.equal(r2.body.firstOpenAt, saved.toISOString());
    });

    test('trùng ngày công qua index một phần là duplicate_day; xóa ngày công của nơi làm đã xóa được chấp nhận', async () => {
      const u = await newUser();
      const jobId = randomUUID();
      const d1 = randomUUID();
      const d2 = randomUUID();
      await sync(u.token, { jobs: [jobChange(jobId, iso('2026-11-01'))], workDays: [dayChange(d1, jobId, '2026-11-02', iso('2026-11-02'))] });

      const dup = await sync(u.token, { workDays: [dayChange(d2, jobId, '2026-11-02', iso('2026-11-03'))] });
      assert.deepEqual(dup.body.results, [{ id: d2, status: 'rejected', code: 'duplicate_day' }]);

      // Xóa mềm nơi làm: xóa ngày công của nó vẫn được, tạo mới thì không
      await sync(u.token, { jobs: [jobChange(jobId, iso('2026-11-05'), iso('2026-11-05'))] });
      const res = await sync(u.token, {
        workDays: [
          dayChange(d1, jobId, '2026-11-02', iso('2026-11-06'), iso('2026-11-06')),
          dayChange(d2, jobId, '2026-11-03', iso('2026-11-06')),
        ],
      });
      assert.deepEqual(res.body.results, [
        { id: d1, status: 'applied' },
        { id: d2, status: 'rejected', code: 'unknown_job' },
      ]);
    });

    test('ghi chú ngày công: lưu qua sync và PUT, sửa và xóa được, bản ghi cũ không có ghi chú trả rỗng', async () => {
      const u = await newUser();
      const jobId = randomUUID();
      const d1 = randomUUID();
      const withNote = (note: string, updatedAt: string) => {
        const c = dayChange(d1, jobId, '2026-11-02', updatedAt);
        return { ...c, data: { ...c.data, note } };
      };

      const r1 = await sync(u.token, { jobs: [jobChange(jobId, iso('2026-11-01'))], workDays: [withNote('  Ca đêm, về muộn  ', iso('2026-11-02'))] });
      assert.deepEqual(r1.body.results, [{ id: d1, status: 'applied' }]);
      assert.equal(r1.body.workDays.find((d: { id: string }) => d.id === d1).note, 'Ca đêm, về muộn');
      assert.equal((await db.cols.workDays.findOne({ _id: d1 }))?.note, 'Ca đêm, về muộn');

      // Sửa ghi chú rồi xóa ghi chú bằng PUT; GET theo tháng trả đúng
      const put = (note: string, at: string) => call('PUT', `/v1/work-days/${d1}`, u.token, { ...withNote(note, at).data });
      assert.equal((await put('Đổi ca', iso('2026-11-03'))).body.note, 'Đổi ca');
      assert.equal((await put('', iso('2026-11-04'))).body.note, '');

      // App cũ không gửi note: lưu thành rỗng, không lỗi
      const old = await sync(u.token, { workDays: [dayChange(d1, jobId, '2026-11-02', iso('2026-11-05'))] });
      assert.deepEqual(old.body.results, [{ id: d1, status: 'applied' }]);

      // Bản ghi tạo trước khi có ghi chú (thiếu trường note) vẫn trả note = ""
      const legacy = randomUUID();
      await db.cols.workDays.insertOne({
        _id: legacy, userId: u.id, jobId, date: '2026-11-09', hours: hours8, allowance: 0, wageSnapshot: 10_320,
        updatedAt: new Date('2026-11-09T00:00:00Z'), deletedAt: null, serverUpdatedAt: new Date(),
      });
      const month = await call('GET', `/v1/work-days?month=2026-11`, u.token);
      assert.equal(month.body.items.find((d: { id: string }) => d.id === legacy).note, '');

      // Quá NOTE_MAX ký tự thì bị từ chối
      const tooLong = await sync(u.token, { workDays: [withNote('a'.repeat(201), iso('2026-11-06'))] });
      assert.equal(tooLong.status, 422);
    });

    test('2.300 ngày công, nhóm trùng thời điểm vắt qua giới hạn: gọi lặp theo hasMore nhận đủ', async () => {
      const u = await newUser();
      const jobId = randomUUID();
      const t1 = new Date('2026-01-01T00:00:01Z');
      const t2 = new Date('2026-01-01T00:00:02Z');
      // 1.900 bản ở t1 và 400 bản ở t2: bản thứ 2.000 nằm giữa nhóm t2
      const docs: WorkDayDoc[] = Array.from({ length: 2_300 }, (_, i) => ({
        _id: randomUUID(),
        userId: u.id,
        jobId,
        date: '2026-01-01',
        hours: hours8,
        allowance: 0,
        wageSnapshot: 10_320,
        updatedAt: t1,
        deletedAt: t1, // đã xóa mềm để không đụng index một ngày một bản
        serverUpdatedAt: i < 1_900 ? t1 : t2,
      }));
      await db.cols.workDays.insertMany(docs);

      const seen = new Set<string>();
      let since: string | null = null;
      for (let round = 0; round < 5; round++) {
        const res = await call('POST', '/v1/sync', u.token, { since, workDays: [] });
        for (const d of res.body.workDays) seen.add(d.id);
        since = res.body.serverTime;
        if (!res.body.hasMore) break;
      }
      assert.equal(seen.size, 2_300);
    });
  });

  describe('Ghi theo lô, bản mới nhất thắng', () => {
    /** Người dùng có sẵn một nơi làm */
    async function userWithJob() {
      const u = await newUser();
      const jobId = randomUUID();
      await sync(u.token, { jobs: [jobChange(jobId, iso('2026-11-01'))] });
      return { ...u, jobId };
    }
    const dateAt = (i: number) => new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);

    test('hai máy ghi cùng lúc: bản mới hơn luôn thắng, dù lệnh nào tới trước', async () => {
      const u = await userWithJob();
      const ids = Array.from({ length: 40 }, () => randomUUID());
      const put = (i: number, allowance: number, updatedAt: string) =>
        call('PUT', `/v1/work-days/${ids[i]}`, u.token, {
          jobId: u.jobId, date: dateAt(i), hours: hours8, allowance, wageSnapshot: 10_320, updatedAt,
        });
      // Nửa đầu đã có bản cũ trên server, nửa sau hai lệnh cùng tạo mới
      await Promise.all(ids.slice(0, 20).map((_, i) => put(i, 1, iso('2026-11-02'))));
      await Promise.all(ids.flatMap((_, i) => [put(i, 300, iso('2026-11-04')), put(i, 200, iso('2026-11-03'))]));
      const saved = await db.cols.workDays.find({ userId: u.id }).toArray();
      assert.deepEqual(saved.map((d) => d.allowance), Array(40).fill(300));
    });

    test('gói lớn chỉ tốn vài lượt gọi MongoDB, không theo số bản ghi', async () => {
      const u = await newUser();
      const jobIds = Array.from({ length: 50 }, () => randomUUID());
      const body = {
        jobs: jobIds.map((id) => jobChange(id, iso('2026-11-01'))),
        workDays: Array.from({ length: 250 }, (_, i) => dayChange(randomUUID(), jobIds[0]!, dateAt(i), iso('2026-11-02'))),
        weeklyHolidayPays: jobIds.map((id) => weeklyChange(randomUUID(), id, iso('2026-11-22'))),
      };
      let res: Awaited<ReturnType<typeof sync>> | undefined;
      const first = await db.countCommands(async () => { res = await sync(u.token, body); });
      assert.ok(res!.body.results.every((r: { status: string }) => r.status === 'applied'));
      assert.equal(res!.body.workDays.length, 250);
      assert.ok(first <= 12, `gói mới tốn ${first} lượt gọi`);

      // Gửi lại cả gói (ví dụ app không nhận được phản hồi): mọi bản là stale, vẫn chỉ vài lượt gọi
      const again = await db.countCommands(async () => { res = await sync(u.token, body); });
      for (const key of ['jobResults', 'results', 'weeklyHolidayPayResults']) {
        assert.ok(res!.body[key].every((r: { status: string }) => r.status === 'stale'), key);
      }
      assert.ok(again <= 15, `gói gửi lại tốn ${again} lượt gọi`);
    });

    test('một gói lẫn nhiều loại kết quả: đúng thứ tự gửi lên, bản lỗi không ảnh hưởng bản khác', async () => {
      const u = await userWithJob();
      const other = await userWithJob();
      const [mine, theirs, moved, fresh, dup] = Array.from({ length: 5 }, () => randomUUID()) as [string, string, string, string, string];
      await sync(other.token, { workDays: [dayChange(theirs, other.jobId, '2026-11-02', iso('2026-11-02'))] });
      await sync(u.token, {
        workDays: [
          dayChange(mine, u.jobId, '2026-11-02', iso('2026-11-10')),
          dayChange(moved, u.jobId, '2026-11-03', iso('2026-11-03')),
        ],
      });

      const res = await sync(u.token, {
        workDays: [
          dayChange(mine, u.jobId, '2026-11-02', iso('2026-11-09')),
          dayChange(theirs, u.jobId, '2026-11-20', iso('2026-11-20')),
          dayChange(moved, u.jobId, '2026-11-02', iso('2026-11-11')),
          dayChange(fresh, u.jobId, '2026-11-05', iso('2026-11-05')),
          dayChange(dup, u.jobId, '2026-11-02', iso('2026-11-12')),
        ],
      });
      assert.deepEqual(res.body.results, [
        { id: mine, status: 'stale' },
        { id: theirs, status: 'rejected', code: 'not_found' },
        { id: moved, status: 'rejected', code: 'duplicate_day' },
        { id: fresh, status: 'applied' },
        { id: dup, status: 'rejected', code: 'duplicate_day' },
      ]);
      assert.equal((await db.cols.workDays.findOne({ _id: moved }))?.date, '2026-11-03');
      assert.equal((await db.cols.workDays.findOne({ _id: theirs }))?.userId, other.id);
    });

    test('tạo lại một ngày bằng id khác và xóa bản cũ trong cùng gói, dù bản xóa đứng sau', async () => {
      const u = await userWithJob();
      const [a, b] = [randomUUID(), randomUUID()];
      await sync(u.token, { workDays: [dayChange(a, u.jobId, '2026-11-02', iso('2026-11-02'))] });
      const res = await sync(u.token, {
        workDays: [
          dayChange(b, u.jobId, '2026-11-02', iso('2026-11-03')),
          dayChange(a, u.jobId, '2026-11-02', iso('2026-11-03'), iso('2026-11-03')),
        ],
      });
      assert.deepEqual(res.body.results, [{ id: b, status: 'applied' }, { id: a, status: 'applied' }]);
    });

    test('sửa nơi làm giữ nguyên createdAt', async () => {
      const u = await userWithJob();
      const before = await db.cols.jobs.findOne({ _id: u.jobId });
      await sync(u.token, { jobs: [jobChange(u.jobId, iso('2026-11-05'))] });
      const after = await db.cols.jobs.findOne({ _id: u.jobId });
      assert.equal(after?.updatedAt.toISOString(), iso('2026-11-05'));
      assert.deepEqual(after?.createdAt, before?.createdAt);
    });

    test('MongoDB lỗi khi ghi: cả gói trả 500 và có log, không báo rejected; gửi lại thì được', async () => {
      const u = await userWithJob();
      const change = dayChange(randomUUID(), u.jobId, '2026-11-02', iso('2026-11-02'));
      const boom = async () => { throw new MongoNetworkError('mất kết nối giả'); };
      const workDays = new Proxy(db.cols.workDays, {
        get(target, key) {
          if (key === 'bulkWrite' || key === 'replaceOne' || key === 'updateOne') return boom;
          const v = Reflect.get(target, key);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      const logged: string[] = [];
      const broken = await startTestServer({
        cols: { ...db.cols, workDays },
        logger: createLogger('error', (line) => logged.push(line)),
      });
      try {
        const res = await fetch(`${broken.base}/v1/sync`, {
          method: 'POST',
          headers: { authorization: `Bearer ${u.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ since: null, workDays: [change] }),
        });
        assert.equal(res.status, 500);
        assert.equal((await json(res)).error.code, 'internal_error');
        assert.ok(logged.some((l) => l.includes('mất kết nối giả')));
      } finally {
        await broken.close();
      }
      assert.deepEqual((await sync(u.token, { workDays: [change] })).body.results, [{ id: change.id, status: 'applied' }]);
    });
  });

  describe('Phản hồi khớp tài liệu OpenAPI', () => {
    /** Dùng .strict() để bắt cả trường thừa chưa ghi vào tài liệu */
    const check = (schema: { safeParse(v: unknown): { success: boolean; error?: unknown } }, body: unknown, what: string) => {
      const r = schema.safeParse(body);
      assert.ok(r.success, `${what}: ${JSON.stringify(r.error)}`);
    };

    test('dev-login, refresh, jobs, sync, work-days, me, settings', async () => {
      const login = await call('POST', '/v1/auth/dev-login', undefined, { name: `oa-${randomUUID().slice(0, 8)}` });
      check(R.AuthResponse.strict(), login.body, 'dev-login');
      const token = login.body.accessToken as string;
      check(R.TokenPairResponse.strict(), (await call('POST', '/v1/auth/refresh', undefined, { refreshToken: login.body.refreshToken })).body, 'refresh');

      const jobId = randomUUID();
      const created = await call('POST', '/v1/jobs', token, { id: jobId, name: 'A', hourlyWage: 10_320, companySize: '5plus' });
      check(R.JobResponse.strict(), created.body, 'createJob');
      check(R.JobList.strict(), (await call('GET', '/v1/jobs', token)).body, 'listJobs');

      const synced = await sync(token, {
        workDays: [dayChange(randomUUID(), jobId, '2026-11-17', iso('2026-11-17T12:00:00Z'))],
        weeklyHolidayPays: [weeklyChange(randomUUID(), jobId, iso('2026-11-22T12:00:00Z'))],
        settings: { deductRate: 3.3, updatedAt: iso('2026-11-22T00:00:00Z') },
        firstOpenAt: iso('2026-11-01T00:00:00Z'),
      });
      check(R.SyncResponse.strict(), synced.body, 'sync');
      assert.equal(synced.body.workDays.length, 1);

      const dayId = randomUUID();
      const put = await call('PUT', `/v1/work-days/${dayId}`, token, {
        jobId, date: '2026-11-18', hours: hours8, allowance: 0, wageSnapshot: 10_320, updatedAt: iso('2026-11-18T12:00:00Z'),
      });
      check(R.WorkDayResponse.strict(), put.body, 'putWorkDay');
      check(R.WorkDaysMonthResponse.strict(), (await call('GET', '/v1/work-days?month=2026-11', token)).body, 'listWorkDays');
      check(R.MeResponse.strict(), (await call('GET', '/v1/me', token)).body, 'me');
      const s = await call('PUT', '/v1/me/settings', token, { deductRate: 9.4, updatedAt: iso('2026-11-23T00:00:00Z') });
      check(R.UserSettingsResponse.strict(), s.body, 'putSettings');
      check(R.ErrorResponse, (await call('GET', '/v1/rules/1999')).body, 'rules 404');
    });
  });

  describe('Tài khoản và cài đặt', () => {
    const settings = (deductRate: number, updatedAt: string) => ({ deductRate, updatedAt: iso(updatedAt) });

    test('GET /v1/me: tên, cách đăng nhập, firstOpenAt; chưa có cài đặt thì settings = null', async () => {
      const u = await newUser({ firstSeenAt: new Date('2026-03-01T00:00:00Z') });
      const res = await call('GET', '/v1/me', u.token);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, {
        id: u.id,
        name: 'Test',
        provider: 'dev',
        role: 'user',
        firstOpenAt: iso('2026-03-01T00:00:00Z'),
        settings: null,
      });
      assert.equal((await call('GET', '/v1/me')).status, 401);
    });

    test('PUT /v1/me/settings: ghi mới, bản cũ hơn là 409 stale_update kèm bản server, dữ liệu sai là 422', async () => {
      const u = await newUser();
      const first = await call('PUT', '/v1/me/settings', u.token, settings(3.3, '2026-11-20T10:00:00Z'));
      assert.equal(first.status, 200);
      assert.deepEqual(first.body, settings(3.3, '2026-11-20T10:00:00Z'));

      const older = await call('PUT', '/v1/me/settings', u.token, settings(9.4, '2026-11-20T09:00:00Z'));
      assert.equal(older.status, 409);
      assert.equal(older.body.error.code, 'stale_update');
      assert.deepEqual(older.body.error.details, settings(3.3, '2026-11-20T10:00:00Z'));

      // Cùng updatedAt cũng giữ bản server, như ngày công
      assert.equal((await call('PUT', '/v1/me/settings', u.token, settings(0, '2026-11-20T10:00:00Z'))).status, 409);

      const bad = await call('PUT', '/v1/me/settings', u.token, settings(3.33, '2026-11-21T00:00:00Z'));
      assert.equal(bad.status, 422);
      assert.equal(bad.body.error.details[0].path, 'deductRate');

      assert.deepEqual((await call('GET', '/v1/me', u.token)).body.settings, settings(3.3, '2026-11-20T10:00:00Z'));
    });

    test('đồng bộ cài đặt giữa hai máy qua /v1/sync', async () => {
      const u = await newUser();
      // Máy A đổi sang thuế 3,3%
      const a = await sync(u.token, { settings: settings(3.3, '2026-11-20T10:00:00Z') });
      assert.equal(a.status, 200);
      assert.equal(a.body.settingsResult, 'applied');
      assert.deepEqual(a.body.settings, settings(3.3, '2026-11-20T10:00:00Z'));

      // Máy B sửa trước đó (offline) rồi mới đồng bộ: bản của máy A thắng, máy B nhận về bản của A
      const b = await sync(u.token, { settings: settings(9.4, '2026-11-20T08:00:00Z') });
      assert.equal(b.body.settingsResult, 'stale');
      assert.deepEqual(b.body.settings, settings(3.3, '2026-11-20T10:00:00Z'));

      // Gói không có settings vẫn nhận bản hiện có
      const c = await sync(u.token, {});
      assert.equal(c.body.settingsResult, null);
      assert.deepEqual(c.body.settings, settings(3.3, '2026-11-20T10:00:00Z'));
    });

    test('người dùng chưa có cài đặt thì sync trả settings = null; người khác không bị ảnh hưởng', async () => {
      const u1 = await newUser();
      const u2 = await newUser();
      await sync(u1.token, { settings: settings(9.4, '2026-11-20T10:00:00Z') });
      const res = await sync(u2.token, {});
      assert.equal(res.body.settings, null);
      assert.equal(res.body.settingsResult, null);
    });

    test('GET /v1/work-days trả payByType trong summary', async () => {
      const u = await newUser();
      const jobId = randomUUID();
      await sync(u.token, {
        jobs: [jobChange(jobId, iso('2026-11-01T00:00:00Z'))],
        workDays: [
          {
            id: randomUUID(),
            data: {
              jobId,
              date: '2026-11-17',
              hours: { x1: 6, x1_5: 2, x2: 0, x2_5: 0, x3: 0 },
              allowance: 10_000,
              wageSnapshot: 10_320,
              updatedAt: iso('2026-11-17T12:00:00Z'),
            },
            deletedAt: null,
          },
        ],
      });
      const res = await call('GET', '/v1/work-days?month=2026-11', u.token);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.summary.payByType, { x1: 61_920, x1_5: 30_960, x2: 0, x2_5: 0, x3: 0 });
      assert.equal(res.body.summary.total, 102_880);
    });
  });
});
