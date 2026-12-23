// Dữ liệu quy định trong scripts/seed-rules.ts: đúng schema và khớp số liệu chính thức.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { RULE_SETS } from '../scripts/seed-rules.ts';
import { dayOfWeek } from '../src/payroll/index.ts';
import { RuleSetInput } from '../src/schemas/index.ts';

describe('Quy định theo năm', () => {
  for (const [year, rules] of Object.entries(RULE_SETS)) {
    test(`${year}: đúng schema, ngày lễ thuộc năm đó, tăng dần và không trùng`, () => {
      assert.ok(RuleSetInput.safeParse(rules).success);
      const dates = rules.holidays.map((h) => h.date);
      assert.ok(dates.every((d) => d.startsWith(`${year}-`)));
      assert.deepEqual(dates, [...new Set(dates)].sort());
    });
  }

  test('lương tối thiểu theo thông báo chính thức', () => {
    assert.equal(RULE_SETS['2026']!.minimumWage, 10_320);
    assert.equal(RULE_SETS['2027']!.minimumWage, 10_700);
  });

  test('có 노동절 và 제헌절, ngày nghỉ chính thức từ năm 2026', () => {
    for (const year of ['2026', '2027']) {
      const dates = RULE_SETS[year]!.holidays.map((h) => h.date);
      assert.ok(dates.includes(`${year}-05-01`));
      assert.ok(dates.includes(`${year}-07-17`));
    }
  });

  test('2027 khớp 월력요항: 7 ngày nghỉ bù, 72 ngày nghỉ tính cả Chủ nhật', () => {
    const { holidays } = RULE_SETS['2027']!;
    assert.equal(holidays.filter((h) => h.name === 'Nghỉ bù').length, 7);
    const sundays = 52;
    assert.equal(sundays + holidays.filter((h) => dayOfWeek(h.date) !== 0).length, 72);
  });
});
