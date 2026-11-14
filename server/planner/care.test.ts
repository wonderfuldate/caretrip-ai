// 追问过滤和画像更新的单元测试（Property 5 的属性测试见任务 4.6）。
import { describe, expect, it } from 'vitest';
import type { CareDimension, Plan, ProfileItem } from '../../shared/types';
import { applyProfileUpdates, careKey, filterCareQuestions, normalizeElderId, toPendingQuestions } from './care';

const q = (dimension: string, elderId: string | null = null, text = `${dimension}？`) => ({
  elderId,
  dimension: dimension as CareDimension,
  text,
  options: [],
});

/** 只含过滤需要的字段的方案 */
const planWith = (opts: { hotel?: boolean; attraction?: boolean }): Plan =>
  ({
    hotel: opts.hotel ? { hotelId: 'h' } : undefined,
    days: [{ date: '2026-10-29', title: '', slots: opts.attraction ? [{ start: '09:00', kind: 'attraction', attractionId: 'a', text: '' }] : [] }],
  }) as unknown as Plan;

const full = planWith({ hotel: true, attraction: true });
const none = { answered: [], skipped: [] };

describe('filterCareQuestions', () => {
  it('只保留 13 个关怀维度内、文字不为空的追问', () => {
    const out = filterCareQuestions([q('mobility', 'mom'), q('zodiac', 'mom'), q('health', 'dad', '  ')], { careAsked: none, plan: full });
    expect(out.map((x) => x.dimension)).toEqual(['mobility']);
  });

  it('去掉已回答或已跳过的；all:维度 也覆盖每位长辈', () => {
    const out = filterCareQuestions(
      [q('mobility', 'mom'), q('health', 'dad'), q('routine', 'mom'), q('routine'), q('luggage', 'dad')],
      { careAsked: { answered: ['mom:mobility', 'all:routine'], skipped: ['dad:health'] }, plan: full },
    );
    expect(out.map((x) => careKey(x.elderId, x.dimension))).toEqual(['dad:luggage']);
  });

  it('方案不含酒店时去掉住宿，没有景点时去掉游玩强度；还没有方案时两者都去掉', () => {
    const qs = [q('lodging'), q('intensity'), q('diet')];
    expect(filterCareQuestions(qs, { careAsked: none, plan: planWith({ attraction: true }) }).map((x) => x.dimension)).toEqual([
      'intensity',
      'diet',
    ]);
    expect(filterCareQuestions(qs, { careAsked: none, plan: planWith({ hotel: true }) }).map((x) => x.dimension)).toEqual([
      'lodging',
      'diet',
    ]);
    expect(filterCareQuestions(qs, { careAsked: none, plan: undefined }).map((x) => x.dimension)).toEqual(['diet']);
  });

  it('同一维度同一长辈去重，保持顺序，最多 3 个', () => {
    const out = filterCareQuestions(
      [q('mobility', 'mom', 'A'), q('mobility', 'mom', 'B'), q('mobility', 'dad'), q('health', 'dad'), q('routine'), q('diet')],
      { careAsked: none, plan: full },
    );
    expect(out.map((x) => x.text)).toEqual(['A', 'mobility？', 'health？']);
  });

  it('与还没回答的追问不重复，总数不超过 3 个', () => {
    const pending = [{ elderId: 'mom', dimension: 'mobility' as const }, { dimension: 'routine' as const }];
    const out = filterCareQuestions([q('mobility', 'mom'), q('routine'), q('health', 'dad'), q('diet')], {
      careAsked: none,
      plan: full,
      pending,
    });
    expect(out.map((x) => x.dimension)).toEqual(['health']);
    // 已有 3 个没回答的追问时不再加新的
    const three = [...pending, { elderId: 'dad', dimension: 'health' as const }];
    expect(filterCareQuestions([q('diet'), q('luggage', 'mom')], { careAsked: none, plan: full, pending: three })).toEqual([]);
  });
});

describe('toPendingQuestions 和 normalizeElderId', () => {
  const elders = [{ id: 'mom' }, { id: 'dad' }];
  it('不认识的长辈编号：一位长辈时归到这位，两位时视为全体', () => {
    expect(normalizeElderId('mom', elders)).toBe('mom');
    expect(normalizeElderId('grandma', elders)).toBeNull();
    expect(normalizeElderId(null, [{ id: 'mom' }])).toBe('mom');
  });
  it('生成编号，选项去空去重最多 4 个', () => {
    let n = 0;
    const out = toPendingQuestions(
      [{ ...q('mobility', 'mom'), options: ['a', 'b', 'a', ' ', 'c', 'd', 'e'] }],
      elders,
      () => `q${++n}`,
    );
    expect(out).toEqual([{ id: 'q1', elderId: 'mom', dimension: 'mobility', text: 'mobility？', options: ['a', 'b', 'c', 'd'] }]);
  });
});

describe('applyProfileUpdates', () => {
  const elders = [{ id: 'mom' }, { id: 'dad' }];
  const base: ProfileItem[] = [
    { id: 'form-mom-language', elderId: 'mom', dimension: 'language', text: '会讲粤语', source: 'form' },
    { id: 'p1', elderId: 'dad', dimension: 'health', text: '高血压', source: 'answer' },
  ];
  let n = 0;
  const opts = { elders, source: 'answer' as const, newId: () => `new${++n}` };

  it('add 生成新编号；全体时每位长辈各一条；重复的跳过', () => {
    n = 0;
    const out = applyProfileUpdates(
      base,
      [
        { op: 'add', id: null, elderId: 'mom', dimension: 'mobility', text: '膝盖不好，爬不了台阶' },
        { op: 'add', id: null, elderId: null, dimension: 'routine', text: '每天要午睡' },
        { op: 'add', id: null, elderId: 'dad', dimension: 'health', text: '高血压' },
      ],
      opts,
    );
    expect(out.slice(2)).toEqual([
      { id: 'new1', elderId: 'mom', dimension: 'mobility', text: '膝盖不好，爬不了台阶', source: 'answer' },
      { id: 'new2', elderId: 'mom', dimension: 'routine', text: '每天要午睡', source: 'answer' },
      { id: 'new3', elderId: 'dad', dimension: 'routine', text: '每天要午睡', source: 'answer' },
    ]);
    expect(base).toHaveLength(2);
  });

  it('update 和 remove 按编号，找不到就忽略', () => {
    const out = applyProfileUpdates(
      base,
      [
        { op: 'update', id: 'p1', elderId: 'dad', dimension: 'health', text: '高血压，早晚 8 点吃降压药' },
        { op: 'update', id: 'nope', elderId: 'dad', dimension: 'health', text: 'x' },
        { op: 'remove', id: 'form-mom-language', elderId: null, dimension: 'language', text: '' },
        { op: 'remove', id: 'nope', elderId: null, dimension: 'language', text: '' },
      ],
      { ...opts, source: 'inferred' },
    );
    expect(out).toEqual([{ id: 'p1', elderId: 'dad', dimension: 'health', text: '高血压，早晚 8 点吃降压药', source: 'inferred' }]);
  });
});
