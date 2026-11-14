import { afterEach, describe, expect, it } from 'vitest';
import {
  addDays,
  addMinutes,
  compareIso,
  dateOf,
  diffDays,
  diffMinutes,
  formatDuration,
  fromEpochMs,
  fromMinutes,
  isValidDate,
  isValidIso,
  isValidTime,
  monthOf,
  normalizeIso,
  timeOf,
  toEpochMs,
  toIso,
  toMinutes,
  weekdayName,
  weekdayOf,
} from './time';

describe('日期与时刻的校验', () => {
  it('检查月份天数和闰年', () => {
    expect(isValidDate('2026-10-28')).toBe(true);
    expect(isValidDate('2026-02-29')).toBe(false);
    expect(isValidDate('2028-02-29')).toBe(true);
    expect(isValidDate('2026-02-30')).toBe(false);
    expect(isValidDate('2026-13-01')).toBe(false);
    expect(isValidDate('2026-1-01')).toBe(false);
  });

  it('时刻只接受 00:00～23:59', () => {
    expect(isValidTime('00:00')).toBe(true);
    expect(isValidTime('23:59')).toBe(true);
    expect(isValidTime('24:00')).toBe(false);
    expect(isValidTime('9:05')).toBe(false);
  });

  it('时间点必须带偏移', () => {
    expect(isValidIso('2026-10-28T09:05:00+08:00')).toBe(true);
    expect(isValidIso('2026-10-28T01:05:00Z')).toBe(true);
    expect(isValidIso('2026-10-28T09:05:00')).toBe(false);
    expect(() => toEpochMs('2026-10-28T09:05:00')).toThrow(RangeError);
  });
});

describe('toIso', () => {
  it('日期加时刻得到北京时间 ISO', () => {
    expect(toIso('2026-10-28', '09:05')).toBe('2026-10-28T09:05:00+08:00');
  });

  it('跨天、跨月、跨年', () => {
    expect(toIso('2026-10-28', '07:00', 1)).toBe('2026-10-29T07:00:00+08:00');
    expect(toIso('2026-10-31', '23:30', 1)).toBe('2026-11-01T23:30:00+08:00');
    expect(toIso('2026-12-31', '08:00', 1)).toBe('2027-01-01T08:00:00+08:00');
  });

  it('格式不对时报错', () => {
    expect(() => toIso('2026-10-28', '25:00')).toThrow(RangeError);
    expect(() => toIso('2026/10/28', '09:00')).toThrow(RangeError);
  });
});

describe('addMinutes、diffMinutes', () => {
  it('跨过午夜和月末', () => {
    expect(addMinutes('2026-10-31T23:50:00+08:00', 20)).toBe('2026-11-01T00:10:00+08:00');
    expect(addMinutes('2026-11-01T00:10:00+08:00', -20)).toBe('2026-10-31T23:50:00+08:00');
    expect(addMinutes('2026-10-28T10:00:00+08:00', -120 - 60)).toBe('2026-10-28T07:00:00+08:00');
  });

  it('其他偏移的输入统一换成 +08:00', () => {
    expect(addMinutes('2026-10-27T16:00:00Z', 0)).toBe('2026-10-28T00:00:00+08:00');
    expect(normalizeIso('2026-10-28T09:05:00.900+08:00')).toBe('2026-10-28T09:05:00+08:00');
  });

  it('diffMinutes 为 a − b', () => {
    expect(diffMinutes('2026-10-29T07:00:00+08:00', '2026-10-28T19:00:00+08:00')).toBe(720);
    expect(diffMinutes('2026-10-28T09:00:00+08:00', '2026-10-28T01:00:00Z')).toBe(0);
    expect(compareIso('2026-10-28T09:00:00+08:00', '2026-10-28T09:01:00+08:00')).toBeLessThan(0);
  });
});

describe('dateOf、timeOf', () => {
  it('按北京时间取日期和时刻', () => {
    expect(dateOf('2026-10-28T09:05:00+08:00')).toBe('2026-10-28');
    expect(timeOf('2026-10-28T09:05:00+08:00')).toBe('09:05');
    expect(dateOf('2026-10-27T16:30:00Z')).toBe('2026-10-28');
    expect(timeOf('2026-10-27T16:30:00Z')).toBe('00:30');
  });

  it('fromEpochMs 精确到秒', () => {
    const ms = Date.UTC(2026, 9, 28, 1, 5, 30, 999);
    expect(fromEpochMs(ms)).toBe('2026-10-28T09:05:30+08:00');
  });
});

describe('日期计算', () => {
  it('weekdayOf：1=周一 … 7=周日', () => {
    expect(weekdayOf('2026-10-26')).toBe(1);
    expect(weekdayOf('2026-10-28')).toBe(3);
    expect(weekdayOf('2026-11-01')).toBe(7);
    expect(weekdayName('2026-10-28')).toBe('周三');
  });

  it('addDays 跨月、跨年、闰年', () => {
    expect(addDays('2026-10-31', 1)).toBe('2026-11-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-10-28', 0)).toBe('2026-10-28');
  });

  it('diffDays、monthOf', () => {
    expect(diffDays('2026-11-01', '2026-10-28')).toBe(4);
    expect(diffDays('2026-10-28', '2026-11-01')).toBe(-4);
    expect(monthOf('2026-11-01')).toBe(11);
  });
});

describe('分钟与时长', () => {
  it('toMinutes、fromMinutes 互换，超出一天时取模', () => {
    expect(toMinutes('17:38')).toBe(17 * 60 + 38);
    expect(fromMinutes(17 * 60 + 38)).toBe('17:38');
    expect(fromMinutes(-10)).toBe('23:50');
    expect(fromMinutes(1450)).toBe('00:10');
  });

  it('formatDuration', () => {
    expect(formatDuration(458)).toBe('7小时38分');
    expect(formatDuration(60)).toBe('1小时');
    expect(formatDuration(45)).toBe('45分钟');
  });
});

describe('不依赖运行环境的时区', () => {
  const original = process.env.TZ;
  afterEach(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });

  it('在纽约时区下结果相同', () => {
    process.env.TZ = 'America/New_York';
    expect(toIso('2026-11-01', '01:30')).toBe('2026-11-01T01:30:00+08:00');
    expect(addMinutes('2026-10-31T23:50:00+08:00', 20)).toBe('2026-11-01T00:10:00+08:00');
    expect(dateOf('2026-10-27T16:30:00Z')).toBe('2026-10-28');
    expect(weekdayOf('2026-11-01')).toBe(7);
    expect(addDays('2026-11-01', 1)).toBe('2026-11-02');
  });
});
