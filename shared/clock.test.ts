import { describe, expect, it } from 'vitest';
import { demoNow, demoNowMs, isValidSpeed, jumpClock, setSpeed, type DemoClock } from './clock';
import { toEpochMs } from './time';

const START = '2026-10-26T20:00:00+08:00';
const clock: DemoClock = { baseDemo: START, baseReal: 1_000_000, speed: 1 };

describe('demoNow', () => {
  it('按倍速推进演示时间，结果为北京时间 ISO', () => {
    expect(demoNow(clock, 1_000_000)).toBe(START);
    expect(demoNow(clock, 1_000_000 + 90_000)).toBe('2026-10-26T20:01:30+08:00');
    expect(demoNow({ ...clock, speed: 60 }, 1_000_000 + 60_000)).toBe('2026-10-26T21:00:00+08:00');
    expect(demoNow({ ...clock, speed: 0 }, 9_999_999)).toBe(START);
  });

  it('接受其他偏移的 baseDemo', () => {
    expect(demoNow({ ...clock, baseDemo: '2026-10-26T12:00:00Z' }, 1_000_000)).toBe(START);
  });
});

describe('jumpClock', () => {
  it('跳到目标时间（往后或往前），倍速不变，之后从目标时间继续走', () => {
    const fast = { ...clock, speed: 60 };
    const jumped = jumpClock(fast, '2026-10-28T07:05:00+08:00', 5_000_000);
    expect(jumped).toEqual({ baseDemo: '2026-10-28T07:05:00+08:00', baseReal: 5_000_000, speed: 60 });
    expect(demoNow(jumped, 5_001_000)).toBe('2026-10-28T07:06:00+08:00');
    const back = jumpClock(jumped, START, 6_000_000);
    expect(demoNow(back, 6_000_000)).toBe(START);
  });
});

describe('setSpeed', () => {
  it('改倍速时演示时间保持连续', () => {
    const real = 1_000_000 + 12_345;
    const before = demoNowMs(clock, real);
    const fast = setSpeed(clock, 60, real);
    expect(fast.speed).toBe(60);
    expect(demoNowMs(fast, real)).toBeCloseTo(before, 6);
    expect(demoNowMs(fast, real + 1000) - before).toBeCloseTo(60_000, 6);
    // 暂停后时间不再走
    const paused = setSpeed(fast, 0, real + 1000);
    expect(demoNow(paused, real + 999_999)).toBe(demoNow(fast, real + 1000));
    expect(toEpochMs(paused.baseDemo) % 1000).toBe(0);
  });

  it('倍速只能是 0～600', () => {
    expect(isValidSpeed(0)).toBe(true);
    expect(isValidSpeed(600)).toBe(true);
    expect(isValidSpeed(601)).toBe(false);
    expect(isValidSpeed(-1)).toBe(false);
    expect(isValidSpeed(Number.NaN)).toBe(false);
    expect(() => setSpeed(clock, 601, 0)).toThrow(RangeError);
  });
});
