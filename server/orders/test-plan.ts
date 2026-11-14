// 测试用的演示方案：用 server/data 的真实数据和演示故事的出行信息，经 assemblePlan 组装（与 planner/assemble.test.ts 的演示主线相同）。
import { fileURLToPath } from 'node:url';
import { loadDatasetFromDir, type Dataset } from '../dataset';
import { assemblePlan } from '../planner/assemble';
import type { PlanDraft, SlotDraft } from '../planner/submit-plan';
import type { Plan, TripRequest } from '../../shared/types';

export const DATA_DIR = fileURLToPath(new URL('../data', import.meta.url));

export const loadRealDataset = (): Dataset => loadDatasetFromDir(DATA_DIR);

export const demoRequestOf = (ds: Dataset): TripRequest => structuredClone(ds.getDemoStory().request) as TripRequest;

const slot = (start: string, kind: SlotDraft['kind'], text: string, extra: Partial<SlotDraft> = {}): SlotDraft => ({
  start,
  end: null,
  kind,
  attractionId: null,
  text,
  walkLevel: null,
  aids: [],
  ...extra,
});

const tourDay = (date: string, title: string, attractionId: string, aids: string[] = []) => ({
  date,
  title,
  slots: [
    slot('09:00', 'attraction', `游览${title}`, { end: '11:30', attractionId, aids }),
    slot('12:00', 'meal', '午饭，软烂清淡'),
    slot('13:30', 'rest', '回酒店午睡'),
  ],
});

/** 演示主线：去程 G66 一等座、返程 CZ3106 经济舱、北京西站接站专车、新侨诺富特适老双床房 4 晚、4 个景点（八达岭加索道） */
export const demoDraft = (): PlanDraft => ({
  legs: [
    { direction: 'outbound', mode: 'train', productId: 'G66', seatClass: 'first', seatPref: '靠过道' },
    { direction: 'return', mode: 'flight', productId: 'CZ3106', seatClass: 'economy', seatPref: null },
  ],
  serviceIds: ['gzs-guide', 'pkx-wheelchair', 'pkx-priority', 'can-wheelchair'],
  pickup: { type: 'car', serviceId: 'bjw-car' },
  hotel: { hotelId: 'bj-hotel-xinqiao-novotel', roomTypeId: 'elder-twin' },
  days: [
    tourDay('2026-10-29', '故宫', 'bj-palace-museum'),
    tourDay('2026-10-30', '八达岭长城', 'bj-badaling', ['八达岭北索道']),
    tourDay('2026-10-31', '颐和园', 'bj-summer-palace'),
    tourDay('2026-11-01', '天坛', 'bj-temple-of-heaven'),
  ],
});

/** 组装演示方案（默认 2 位长辈：妈妈和爸爸） */
export function assembleDemoPlan(ds: Dataset, request: TripRequest = demoRequestOf(ds), draft: PlanDraft = demoDraft()): Plan {
  const r = assemblePlan(draft, request, ds);
  if (!r.ok) throw new Error(`组装失败：${r.errors.join('；')}`);
  return r.plan;
}
