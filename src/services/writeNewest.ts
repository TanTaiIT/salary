// Ghi nhiều bản ghi đồng bộ (nơi làm, ngày công, 주휴수당) theo nguyên tắc "bản sửa mới nhất thắng".
import { MongoBulkWriteError, type Collection } from 'mongodb';
import { HttpError } from '../lib/http.ts';

interface SyncedDoc {
  _id: string;
  userId: string;
  /** Chỉ ghi khi tạo mới, không đổi khi sửa */
  createdAt?: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  serverUpdatedAt: Date;
}

export type WriteOutcome<D> =
  /** doc là bản vừa gửi; riêng createdAt có thể khác bản đang lưu */
  | { status: 'applied'; doc: D }
  /** doc là bản trên server, mới hơn hoặc bằng bản gửi lên */
  | { status: 'stale'; doc: D }
  | { status: 'rejected'; error: HttpError };

export interface RejectErrors<D> {
  /** Id đã thuộc về người dùng khác */
  notFound(doc: D): HttpError;
  /** Đụng index unique khác _id, ví dụ ngày này đã có ngày công khác */
  duplicate(doc: D): HttpError;
}

const DUPLICATE_KEY = 11000;

/**
 * Ghi cả lô, trả kết quả theo đúng thứ tự gửi vào. Phần tử là HttpError thì coi như đã bị từ chối, không ghi.
 *
 * Điều kiện "bản trên server cũ hơn" nằm trong chính lệnh ghi, nên hai máy ghi cùng lúc không đè nhầm bản mới hơn.
 * Bình thường mỗi lô chỉ tốn một lượt gọi MongoDB; chỉ khi có bản không ghi được mới phải đọc lại để biết lý do.
 * Lỗi của MongoDB (mất kết nối, hết dung lượng) được ném ra, không biến thành "rejected": bản ghi không có lỗi gì,
 * app chỉ cần gửi lại cả gói, bản nào đã ghi rồi sẽ là "stale".
 */
export async function writeNewest<D extends SyncedDoc>(
  collection: Collection<D>,
  items: readonly (D | HttpError)[],
  errors: RejectErrors<D>,
): Promise<WriteOutcome<D>[]> {
  // Các collection có kiểu khác nhau nhưng cùng các trường của SyncedDoc; ép kiểu chung để dùng một hàm
  const col = collection as unknown as Collection<SyncedDoc>;
  const outcomes = new Array<WriteOutcome<D>>(items.length);
  const deletes: { index: number; doc: D }[] = [];
  const upserts: { index: number; doc: D }[] = [];
  items.forEach((item, index) => {
    if (item instanceof HttpError) outcomes[index] = { status: 'rejected', error: item };
    else (item.deletedAt ? deletes : upserts).push({ index, doc: item });
  });

  // Xóa trước, để xóa một ngày rồi tạo lại ngày đó bằng id khác trong cùng gói không bị báo trùng
  for (const group of [deletes, upserts]) {
    let pending = group;
    for (let attempt = 1; pending.length > 0; attempt++) {
      const failed = new Set(await writeIfNewer(col, pending.map((p) => p.doc)));
      const conflicts = pending.filter((_, i) => failed.has(i));
      for (const [i, { index, doc }] of pending.entries()) {
        if (!failed.has(i)) outcomes[index] = { status: 'applied', doc };
      }
      if (conflicts.length === 0) break;

      const stored = new Map<string, SyncedDoc>();
      for (const d of await col.find({ _id: { $in: conflicts.map((c) => c.doc._id) } }).toArray()) stored.set(d._id, d);

      pending = [];
      for (const c of conflicts) {
        const current = stored.get(c.doc._id);
        if (current && current.userId !== c.doc.userId) {
          outcomes[c.index] = { status: 'rejected', error: errors.notFound(c.doc) };
        } else if (current && current.updatedAt >= c.doc.updatedAt) {
          outcomes[c.index] = { status: 'stale', doc: current as unknown as D };
        } else if (current && attempt === 1) {
          // Có thể máy khác vừa tạo cùng id với bản cũ hơn, đúng lúc lệnh này cũng đang tạo: ghi lại sẽ được
          pending.push(c);
        } else {
          outcomes[c.index] = { status: 'rejected', error: errors.duplicate(c.doc) };
        }
      }
    }
  }
  return outcomes;
}

/**
 * Tạo mới, hoặc ghi đè nếu bản đang có cũ hơn. Trả về vị trí các bản không ghi được vì trùng khóa:
 * bản trên server mới hơn hay của người khác cũng rơi vào đây, vì lệnh upsert sẽ thử tạo mới và đụng _id.
 */
async function writeIfNewer(col: Collection<SyncedDoc>, docs: readonly SyncedDoc[]): Promise<number[]> {
  const ops = docs.map(({ _id, userId, createdAt, ...fields }) => ({
    updateOne: {
      filter: { _id, userId, updatedAt: { $lt: fields.updatedAt } },
      update: { $set: fields, ...(createdAt ? { $setOnInsert: { createdAt } } : {}) },
      upsert: true,
    },
  }));
  try {
    await col.bulkWrite(ops, { ordered: false });
    return [];
  } catch (err) {
    if (!(err instanceof MongoBulkWriteError) || err.result.getWriteConcernError()) throw err;
    const writeErrors = [err.writeErrors].flat();
    if (writeErrors.length === 0 || writeErrors.some((e) => e.code !== DUPLICATE_KEY)) throw err;
    return writeErrors.map((e) => e.index);
  }
}
