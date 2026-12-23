import { dayPay } from '../payroll/index.ts';
import type { WorkDayChange } from '../schemas/index.ts';
import type { Collections, WorkDayDoc } from '../db/client.ts';
import { HttpError } from '../lib/http.ts';
import { writeNewest, type WriteOutcome } from './writeNewest.ts';

export interface UserJobIds {
  /** Nơi làm chưa xóa: bắt buộc khi tạo hoặc sửa ngày công */
  active: Set<string>;
  /** Mọi nơi làm của người dùng, kể cả đã xóa mềm: đủ cho thay đổi xóa ngày công */
  owned: Set<string>;
}

export async function userJobIds(cols: Collections, userId: string): Promise<UserJobIds> {
  const jobs = await cols.jobs.find({ userId }, { projection: { _id: 1, deletedAt: 1 } }).toArray();
  return {
    active: new Set(jobs.filter((j) => j.deletedAt == null).map((j) => j._id)),
    owned: new Set(jobs.map((j) => j._id)),
  };
}

/** Ghi các thay đổi ngày công theo nguyên tắc "bản sửa mới nhất thắng" (xem writeNewest). */
export function applyWorkDayChanges(
  cols: Collections,
  userId: string,
  changes: readonly WorkDayChange[],
  jobIds: UserJobIds,
  now = new Date(),
): Promise<WriteOutcome<WorkDayDoc>[]> {
  const items = changes.map(({ id, data, deletedAt }): WorkDayDoc | HttpError => {
    // Xóa ngày công của nơi làm đã xóa mềm vẫn hợp lệ (app xóa nơi làm thì xóa luôn các ngày của nó)
    const allowed = deletedAt ? jobIds.owned : jobIds.active;
    if (!allowed.has(data.jobId)) {
      return new HttpError(422, 'unknown_job', 'Nơi làm việc không tồn tại', { id, jobId: data.jobId });
    }
    return {
      _id: id,
      userId,
      jobId: data.jobId,
      date: data.date,
      hours: data.hours,
      allowance: data.allowance,
      wageSnapshot: data.wageSnapshot,
      note: data.note,
      updatedAt: new Date(data.updatedAt),
      deletedAt: deletedAt ? new Date(deletedAt) : null,
      serverUpdatedAt: now,
    };
  });
  return writeNewest(cols.workDays, items, {
    notFound: (d) => new HttpError(404, 'not_found', 'Không tìm thấy ngày công', { id: d._id }),
    duplicate: (d) =>
      new HttpError(409, 'duplicate_day', 'Ngày này đã có một ngày công khác', { id: d._id, date: d.date }),
  });
}

export function toApi(doc: WorkDayDoc) {
  return {
    id: doc._id,
    jobId: doc.jobId,
    date: doc.date,
    hours: doc.hours,
    allowance: doc.allowance,
    wageSnapshot: doc.wageSnapshot,
    note: doc.note ?? '',
    updatedAt: doc.updatedAt.toISOString(),
    deletedAt: doc.deletedAt?.toISOString() ?? null,
    pay: dayPay({ date: doc.date, hours: doc.hours, allowance: doc.allowance, wage: doc.wageSnapshot }),
  };
}
