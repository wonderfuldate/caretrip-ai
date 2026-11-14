// 查询工具和 submit_plan 的单元测试：用 server/data 的真实演示数据。
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadDatasetFromDir } from '../dataset';
import type { TripRequest } from '../../shared/types';
import { executeTool, isToolError, PLANNER_TOOL_NAMES, PLANNER_TOOLS, type ToolContext } from './tools';

const DATA_DIR = fileURLToPath(new URL('../data', import.meta.url));
const ds = loadDatasetFromDir(DATA_DIR);
const request = structuredClone(ds.getDemoStory().request) as TripRequest;
const ctx: ToolContext = { dataset: ds, request };

type AnyObj = Record<string, any>;
const run = (name: string, args: unknown): AnyObj => executeTool(name, args, ctx) as AnyObj;

/** 严格模式：每个 object 的属性都在 required 中，并且 additionalProperties 为 false */
function strictProblems(schema: unknown, path = '$'): string[] {
  if (schema === null || typeof schema !== 'object') return [];
  const s = schema as AnyObj;
  const out: string[] = [];
  if (s.type === 'object' || (Array.isArray(s.type) && s.type.includes('object'))) {
    const keys = Object.keys(s.properties ?? {});
    if (s.additionalProperties !== false) out.push(`${path}: additionalProperties 不是 false`);
    const required: string[] = s.required ?? [];
    if (keys.length !== required.length || keys.some((k) => !required.includes(k))) out.push(`${path}: required 与属性不一致`);
    for (const k of keys) out.push(...strictProblems(s.properties[k], `${path}.${k}`));
  }
  if (s.items) out.push(...strictProblems(s.items, `${path}[]`));
  for (const [i, alt] of (s.anyOf ?? []).entries()) out.push(...strictProblems(alt, `${path}|${i}`));
  return out;
}

const submitArgs = (plan: unknown) => ({
  reply: '给爸妈排好了',
  plan,
  careQuestions: [{ elderId: 'mom', dimension: 'mobility', text: '妈妈走路方便吗？', options: ['走得动', '膝盖不好'] }],
  profileUpdates: [],
  destinationOptions: [],
});

const demoPlanDraft = () => ({
  legs: [
    { direction: 'outbound', mode: 'train', productId: 'G66', seatClass: 'first', seatPref: '靠过道' },
    { direction: 'return', mode: 'flight', productId: 'CZ3106', seatClass: 'economy', seatPref: null },
  ],
  serviceIds: [],
  pickup: { type: 'car', serviceId: 'bjw-car' },
  hotel: { hotelId: 'bj-hotel-xinqiao-novotel', roomTypeId: 'elder-twin' },
  days: [
    ['2026-10-29', 'bj-palace-museum', []],
    ['2026-10-30', 'bj-badaling', ['八达岭北索道']],
    ['2026-10-31', 'bj-summer-palace', []],
    ['2026-11-01', 'bj-temple-of-heaven', []],
  ].map(([date, attractionId, aids]) => ({
    date,
    title: '游玩',
    slots: [{ start: '09:00', end: '11:30', kind: 'attraction', attractionId, text: '上午游览', walkLevel: null, aids }],
  })),
});

describe('工具定义', () => {
  it('9 个工具，名称一一对应，参数都是严格 JSON Schema', () => {
    expect(PLANNER_TOOLS.map((t) => t.name)).toEqual([...PLANNER_TOOL_NAMES]);
    for (const t of PLANNER_TOOLS) {
      expect(t.strict).toBe(true);
      expect(t.description?.length).toBeGreaterThan(10);
      expect(strictProblems(t.parameters, t.name)).toEqual([]);
    }
  });
});

describe('executeTool：查询工具返回精简结果', () => {
  it('list_destinations', () => {
    const r = run('list_destinations', '{}');
    expect(r.destinations.map((d: AnyObj) => d.city)).toEqual(expect.arrayContaining(['北京', '杭州']));
    expect(r.destinations[0].featuredAttractions.every((n: unknown) => typeof n === 'string')).toBe(true);
  });

  it('search_trains（JSON 字符串参数）', () => {
    const r = run(
      'search_trains',
      JSON.stringify({ from: '广州', to: '北京', date: '2026-10-28', earliestDepart: '09:00', latestArrive: '19:00' }),
    );
    const t = r.trains[0];
    expect(t.id).toBe('G66');
    expect(Object.keys(t)).toEqual([
      'id', 'from', 'fromId', 'to', 'toId', 'depart', 'arrive', 'durationMin', 'stops', 'seats', 'elderScore', 'elderReason',
    ]);
    expect(t).toMatchObject({ from: '广州南站', toId: 'bj-west', depart: '10:00', arrive: '18:00', stops: 4 });
    expect(t.seats.find((s: AnyObj) => s.code === 'first')).toMatchObject({
      name: '一等座',
      price: 1380,
      available: true,
      aisleSeats: 'C、D',
    });
    expect(r.trains.every((x: AnyObj) => x.depart >= '09:00')).toBe(true);
  });

  it('search_flights', () => {
    const r = run('search_flights', { from: '北京', to: '广州', date: '2026-11-01', earliestDepart: null, latestArrive: null });
    expect(r.flights[0]).toMatchObject({ id: 'CZ3106', fromId: 'pkx', fromTerminal: '主航站楼', toTerminal: 'T2', jetBridge: true });
    expect(r.flights[0].cabins[0]).toMatchObject({ code: 'economy', price: 1100, available: true });
  });

  it('get_station 和 list_services', () => {
    const st = run('get_station', { stationId: 'bj-west' }).station;
    expect(st).toMatchObject({ id: 'bj-west', name: '北京西站', kind: 'rail' });
    expect(st.pickupPoints.length).toBeGreaterThan(0);
    expect(st.stepHints).toBeUndefined();
    const services = run('list_services', { stationId: 'bj-west' }).services;
    expect(services.find((s: AnyObj) => s.id === 'bjw-car')).toMatchObject({
      type: 'car',
      typeName: '接站专车',
      price: 260,
      car: { driverTitle: '张师傅' },
    });
  });

  it('search_hotels', () => {
    const r = run('search_hotels', { city: '北京', nearStationId: 'bj-west', tags: ['elevator', '浴室有扶手'], maxPricePerNight: null });
    const h = r.hotels[0];
    expect(h).toMatchObject({ id: 'bj-hotel-xinqiao-novotel', area: '前门·天安门' });
    expect(h.rooms).toContainEqual({ id: 'elder-twin', name: '适老双床房', price: 818, elderFriendly: true });
    expect(h.toStation).toEqual(expect.objectContaining({ minutes: expect.any(Number) }));
    expect(h.elderTags).toContain('有电梯');
    expect(h.address).toBeUndefined();
  });

  it('search_attractions：给日期时标出闭馆和当天活动', () => {
    const r = run('search_attractions', { city: '北京', date: '2026-10-26', maxWalkLevel: null });
    const palace = r.attractions.find((a: AnyObj) => a.id === 'bj-palace-museum');
    expect(palace).toMatchObject({ closed: true, openHours: null, ticket: { fullPrice: 60, senior: ['60 周岁以上半价'] } });
    expect(palace.closedReason).toContain('周一闭馆');
    const square = r.attractions.find((a: AnyObj) => a.id === 'bj-tiananmen');
    expect(square.events).toContainEqual(expect.stringContaining('降旗仪式'));
    const badaling = run('search_attractions', { city: '北京', date: null, maxWalkLevel: 'mid' }).attractions.find(
      (a: AnyObj) => a.id === 'bj-badaling',
    );
    expect(badaling.aids).toContainEqual(expect.objectContaining({ name: '八达岭北索道', price: 140 }));
    expect(badaling.closedWeekdays).toBe('无');
  });

  it('get_weather', () => {
    const r = run('get_weather', { city: '北京', date: '2026-10-28' });
    expect(r.weather).toMatchObject({ city: '北京', date: '2026-10-28' });
    expect(r.weather.temp).toMatch(/℃$/);
  });
});

describe('executeTool：出错返回 { error }，不抛出', () => {
  it.each([
    ['search_trains', { from: '广州', to: '北京' }, /date/],
    ['search_trains', '{ oops', /不是合法的 JSON/],
    ['search_trains', { from: '火星', to: '北京', date: '2026-10-28' }, /不认识的城市或站点“火星”/],
    ['search_flights', { from: '北京', to: '广州', date: '2026/11/01' }, /YYYY-MM-DD/],
    ['get_station', { stationId: 'nowhere' }, /站点 nowhere 不存在/],
    ['list_services', { stationId: 'nowhere' }, /站点 nowhere 不存在/],
    ['search_hotels', { city: '北京', tags: ['会飞'] }, /不认识的适老标签/],
    ['search_attractions', { city: '北京', maxWalkLevel: 'extreme' }, /maxWalkLevel/],
    ['get_weather', { city: '北京', date: '2027-01-01' }, /没有北京 2027-01-01 的天气数据/],
    ['book_hotel', {}, /没有这个工具/],
  ])('%s %j', (name, args, pattern) => {
    const r = executeTool(name, args, ctx);
    expect(isToolError(r)).toBe(true);
    expect((r as { error: string }).error).toMatch(pattern);
  });
});

describe('executeTool：submit_plan', () => {
  it('组装成功时返回参数和方案', () => {
    const r = run('submit_plan', JSON.stringify(submitArgs(demoPlanDraft())));
    expect(r.ok).toBe(true);
    expect(r.args.careQuestions[0].dimension).toBe('mobility');
    expect(r.plan.total).toBe(9031);
    expect(r.plan.overBudget).toBe(1031);
  });

  it('plan 为 null 表示本轮不修改方案', () => {
    const r = run('submit_plan', submitArgs(null));
    expect(r).toMatchObject({ ok: true, plan: null });
  });

  it('编号不对时逐条列出问题', () => {
    const draft = demoPlanDraft();
    draft.legs[0]!.productId = 'G9999';
    draft.hotel.roomTypeId = 'presidential';
    const r = run('submit_plan', submitArgs(draft));
    expect(r.error).toMatch(/^方案有 2 处问题/);
    expect(r.error).toContain('1. 去程车次 G9999 不存在');
    expect(r.error).toContain('2. 北京新侨诺富特饭店没有房型 presidential');
  });

  it('参数格式不对、没有出行信息', () => {
    expect(run('submit_plan', { plan: null }).error).toMatch(/reply/);
    const bad = submitArgs({ ...demoPlanDraft(), pickup: { type: 'taxi', serviceId: null } });
    expect(run('submit_plan', bad).error).toMatch(/plan\.pickup\.type/);
    const noRequest = executeTool('submit_plan', submitArgs(demoPlanDraft()), { dataset: ds }) as AnyObj;
    expect(noRequest.error).toContain('还没有出行信息');
  });
});
