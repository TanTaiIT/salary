// Nạp quy định các năm trong RULE_SETS vào collection ruleSets. Chạy lại nhiều lần vẫn cùng kết quả,
// nhưng ghi đè mọi chỉnh sửa admin đã làm cho các năm này. Chạy: pnpm seed
// Nguồn: lương tối thiểu theo thông báo của Bộ Lao động (고용노동부), ngày lễ theo 월력요항 từng năm.
// 1/5 (노동절) và 17/7 (제헌절) là ngày nghỉ chính thức từ năm 2026, có nghỉ bù khi trùng cuối tuần.
import { loadConfig } from '../src/config.ts';
import { connectMongo, getCollections } from '../src/db/client.ts';
import type { RuleSetInput } from '../src/schemas/index.ts';

const weeklyHoliday = { minHours: 15, maxHours: 40, paidHours: 8 };

const rules2026: RuleSetInput = {
  minimumWage: 10_320,
  weeklyHoliday,
  holidays: [
    { date: '2026-01-01', name: 'Năm mới' },
    { date: '2026-02-16', name: 'Seollal' },
    { date: '2026-02-17', name: 'Seollal' },
    { date: '2026-02-18', name: 'Seollal' },
    { date: '2026-03-01', name: 'Ngày độc lập' },
    { date: '2026-03-02', name: 'Nghỉ bù' },
    { date: '2026-05-01', name: 'Ngày lao động' },
    { date: '2026-05-05', name: 'Ngày thiếu nhi' },
    { date: '2026-05-24', name: 'Phật đản' },
    { date: '2026-05-25', name: 'Nghỉ bù' },
    { date: '2026-06-03', name: 'Bầu cử địa phương' },
    { date: '2026-06-06', name: 'Ngày tưởng niệm' },
    { date: '2026-07-17', name: 'Ngày hiến pháp' },
    { date: '2026-08-15', name: 'Ngày giải phóng' },
    { date: '2026-08-17', name: 'Nghỉ bù' },
    { date: '2026-09-24', name: 'Chuseok' },
    { date: '2026-09-25', name: 'Chuseok' },
    { date: '2026-09-26', name: 'Chuseok' },
    { date: '2026-10-03', name: 'Ngày lập quốc' },
    { date: '2026-10-05', name: 'Nghỉ bù' },
    { date: '2026-10-09', name: 'Ngày Hangul' },
    { date: '2026-12-25', name: 'Giáng sinh' },
  ],
};

const rules2027: RuleSetInput = {
  minimumWage: 10_700,
  weeklyHoliday,
  holidays: [
    { date: '2027-01-01', name: 'Năm mới' },
    { date: '2027-02-06', name: 'Seollal' },
    { date: '2027-02-07', name: 'Seollal' },
    { date: '2027-02-08', name: 'Seollal' },
    { date: '2027-02-09', name: 'Nghỉ bù' },
    { date: '2027-03-01', name: 'Ngày độc lập' },
    { date: '2027-05-01', name: 'Ngày lao động' },
    { date: '2027-05-03', name: 'Nghỉ bù' },
    { date: '2027-05-05', name: 'Ngày thiếu nhi' },
    { date: '2027-05-13', name: 'Phật đản' },
    { date: '2027-06-06', name: 'Ngày tưởng niệm' },
    { date: '2027-07-17', name: 'Ngày hiến pháp' },
    { date: '2027-07-19', name: 'Nghỉ bù' },
    { date: '2027-08-15', name: 'Ngày giải phóng' },
    { date: '2027-08-16', name: 'Nghỉ bù' },
    { date: '2027-09-14', name: 'Chuseok' },
    { date: '2027-09-15', name: 'Chuseok' },
    { date: '2027-09-16', name: 'Chuseok' },
    { date: '2027-10-03', name: 'Ngày lập quốc' },
    { date: '2027-10-04', name: 'Nghỉ bù' },
    { date: '2027-10-09', name: 'Ngày Hangul' },
    { date: '2027-10-11', name: 'Nghỉ bù' },
    { date: '2027-12-25', name: 'Giáng sinh' },
    { date: '2027-12-27', name: 'Nghỉ bù' },
  ],
};

export const RULE_SETS: Readonly<Record<string, RuleSetInput>> = { 2026: rules2026, 2027: rules2027 };

if (import.meta.main) {
  const config = loadConfig();
  const { client, db } = await connectMongo(config.mongo.uri, config.mongo.db);
  try {
    for (const [year, rules] of Object.entries(RULE_SETS)) {
      const doc = { _id: year, year: Number(year), ...rules, updatedAt: new Date() };
      await getCollections(db).ruleSets.replaceOne({ _id: year }, doc, { upsert: true });
      console.log(`Đã nạp quy định năm ${year}`);
    }
  } finally {
    await client.close();
  }
}
