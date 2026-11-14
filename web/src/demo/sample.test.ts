import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emitSampleFilled, getLastSample, onSampleFilled, SAMPLE_EVENT, type SampleData } from './sample';

const sample = {
  title: '结婚 40 周年·爸妈的北京之旅',
  request: { childTitle: '女儿' },
  childLines: ['爸爸一直想看天安门升国旗'],
  careAnswers: [],
  demoStartAt: '2026-10-26T20:00:00+08:00',
} as unknown as SampleData;

describe('填入示例信息的事件总线', () => {
  const g = globalThis as { window?: unknown };
  let saved: unknown;

  beforeEach(() => {
    saved = g.window;
    g.window = new EventTarget();
  });

  afterEach(() => {
    g.window = saved;
  });

  it('订阅者收到发出的示例信息，取消订阅后不再收到', () => {
    const got: SampleData[] = [];
    const off = onSampleFilled((s) => got.push(s));
    emitSampleFilled(sample);
    expect(got).toEqual([sample]);
    expect(getLastSample()).toBe(sample);
    off();
    emitSampleFilled(sample);
    expect(got).toHaveLength(1);
  });

  it('事件名为 xiaoxing:sample，detail 为示例信息', () => {
    let detail: unknown;
    (g.window as EventTarget).addEventListener(SAMPLE_EVENT, (e) => {
      detail = (e as CustomEvent).detail;
    });
    expect(SAMPLE_EVENT).toBe('xiaoxing:sample');
    emitSampleFilled(sample);
    expect(detail).toBe(sample);
  });

  it('没有 window 时不报错', () => {
    g.window = undefined;
    const off = onSampleFilled(() => {});
    expect(() => emitSampleFilled(sample)).not.toThrow();
    off();
  });
});
