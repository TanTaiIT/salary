import type { JobChange } from '../schemas/index.ts';
import type { Collections, JobDoc } from '../db/client.ts';
import { HttpError } from '../lib/http.ts';
import { writeNewest, type WriteOutcome } from './writeNewest.ts';

/** Ghi các thay đổi nơi làm việc theo nguyên tắc "bản sửa mới nhất thắng" (xem writeNewest). */
export function applyJobChanges(
  cols: Collections,
  userId: string,
  changes: readonly JobChange[],
  now = new Date(),
): Promise<WriteOutcome<JobDoc>[]> {
  const docs = changes.map(
    ({ id, data, deletedAt }): JobDoc => ({
      _id: id,
      userId,
      name: data.name,
      hourlyWage: data.hourlyWage,
      companySize: data.companySize,
      createdAt: now,
      updatedAt: new Date(data.updatedAt),
      deletedAt: deletedAt ? new Date(deletedAt) : null,
      serverUpdatedAt: now,
    }),
  );
  // Nơi làm không có index unique nào ngoài _id, nên trùng khóa luôn là id của người khác
  const notFound = (d: JobDoc) => new HttpError(404, 'not_found', 'Không tìm thấy nơi làm việc', { id: d._id });
  return writeNewest(cols.jobs, docs, { notFound, duplicate: notFound });
}

export function jobToApi(j: JobDoc) {
  return {
    id: j._id,
    name: j.name,
    hourlyWage: j.hourlyWage,
    companySize: j.companySize,
    updatedAt: j.updatedAt.toISOString(),
  };
}

/** Bản dùng cho đồng bộ: có deletedAt để máy khác nhận được việc xóa */
export function jobToSyncApi(j: JobDoc) {
  return { ...jobToApi(j), deletedAt: j.deletedAt?.toISOString() ?? null };
}
