import type { WeeklyHolidayPayChange } from '../schemas/index.ts';
import type { Collections, WeeklyHolidayPayDoc } from '../db/client.ts';
import { HttpError } from '../lib/http.ts';
import type { UserJobIds } from './workDays.ts';
import { writeNewest, type WriteOutcome } from './writeNewest.ts';

/**
 * Ghi các khoản 주휴수당 theo nguyên tắc "bản sửa mới nhất thắng" (xem writeNewest).
 * Lưu đúng amount app gửi: app tính bằng src/payroll và người dùng đã xác nhận.
 */
export function applyWeeklyHolidayPayChanges(
  cols: Collections,
  userId: string,
  changes: readonly WeeklyHolidayPayChange[],
  jobIds: UserJobIds,
  now = new Date(),
): Promise<WriteOutcome<WeeklyHolidayPayDoc>[]> {
  const items = changes.map(({ id, data, deletedAt }): WeeklyHolidayPayDoc | HttpError => {
    const allowed = deletedAt ? jobIds.owned : jobIds.active;
    if (!allowed.has(data.jobId)) {
      return new HttpError(422, 'unknown_job', 'Nơi làm việc không tồn tại', { id, jobId: data.jobId });
    }
    return {
      _id: id,
      userId,
      jobId: data.jobId,
      weekStart: data.weekStart,
      amount: data.amount,
      updatedAt: new Date(data.updatedAt),
      deletedAt: deletedAt ? new Date(deletedAt) : null,
      serverUpdatedAt: now,
    };
  });
  return writeNewest(cols.weeklyHolidayPays, items, {
    notFound: (d) => new HttpError(404, 'not_found', 'Không tìm thấy khoản 주휴수당', { id: d._id }),
    duplicate: (d) =>
      new HttpError(409, 'duplicate_week', 'Tuần này đã có một khoản 주휴수당 khác', { id: d._id, weekStart: d.weekStart }),
  });
}

export function weeklyToApi(doc: WeeklyHolidayPayDoc) {
  return {
    id: doc._id,
    jobId: doc.jobId,
    weekStart: doc.weekStart,
    amount: doc.amount,
    updatedAt: doc.updatedAt.toISOString(),
    deletedAt: doc.deletedAt?.toISOString() ?? null,
  };
}
