// 演示控制相关测试用的手工数据：行程卡（两段陪行步骤、几条提醒）和出行信息。只给测试使用。
import type { DemoState, LegGuide, Reminder, TripCard, TripRequest } from '../../shared/types';
import { createInitialState } from '../state/store';

export const DEMO_START = '2026-10-26T20:00:00+08:00';

export function reminder(id: string, kind: string, triggerAt: string, status: Reminder['status'] = 'scheduled'): Reminder {
  return { id, kind, triggerAt, mandarin: `${id} 提醒`, dialect: `${id} 粤语`, status };
}

const RAIL_STEPS = ['出门', '进站', '检票', '上车', '到站', '出站'];

export function legGuide(legId: string, current = 0): LegGuide {
  const back = legId.includes('back');
  return {
    legId,
    mode: 'train',
    direction: back ? 'return' : 'outbound',
    productId: back ? 'G79' : 'G80',
    fromName: back ? '北京西站' : '广州南站',
    toName: back ? '广州南站' : '北京西站',
    departAt: back ? '2026-11-01T10:00:00+08:00' : '2026-10-28T10:00:00+08:00',
    arriveAt: back ? '2026-11-01T17:47:00+08:00' : '2026-10-28T17:38:00+08:00',
    leaveAt: back ? '2026-11-01T08:35:00+08:00' : '2026-10-28T08:10:00+08:00',
    seatText: '2 车 6C、6D',
    steps: RAIL_STEPS.map((title, i) => ({ key: `s${i}`, title, mandarin: `${title}普通话`, dialect: `${title}粤语` })),
    current,
    delayMin: 0,
  };
}

/** 去程 10-28 G80（07:10 出门提醒、17:23 到站提醒），10-29 第一个游玩日，11-01 返程 */
export function makeReminders(): Reminder[] {
  return [
    reminder('eve', 'eve', '2026-10-27T19:00:00+08:00'),
    reminder('leave', 'leave', '2026-10-28T07:10:00+08:00'),
    reminder('arr', 'arriving', '2026-10-28T17:23:00+08:00'),
    reminder('day1', 'dayLeave', '2026-10-29T08:30:00+08:00'),
    reminder('arr2', 'arriving', '2026-11-01T17:32:00+08:00'),
  ];
}

export function makeTripCard(overrides: Partial<TripCard> = {}): TripCard {
  return {
    orderId: 'order-1',
    primaryElderId: 'mom',
    legs: [legGuide('leg-out'), legGuide('leg-back')],
    days: [
      {
        date: '2026-10-29',
        title: '天安门和故宫',
        slots: [{ start: '09:00', kind: 'attraction', attractionId: 'bj-palace-museum', text: '故宫博物院' }],
      },
    ],
    reminders: makeReminders(),
    faq: [],
    overview: { mandarin: '行程概要', dialect: '行程概要粤语' },
    dayCards: [],
    compiled: { dialectDone: false, audioDone: false },
    delivered: true,
    opened: true,
    tripEnded: false,
    ...overrides,
  };
}

export function makeRequest(): TripRequest {
  return {
    childTitle: '女儿',
    packageType: 'gift',
    elders: [
      { id: 'dad', title: '爸爸', name: '林国强', phone: '13800000102', dialect: 'yue', isPrimary: false },
      { id: 'mom', title: '妈妈', name: '陈秀英', phone: '13800000101', dialect: 'yue', isPrimary: true },
    ],
    origin: '广州',
    destination: '北京',
    aiRecommend: false,
    departDate: '2026-10-28',
    returnDate: '2026-11-01',
    pickup: { type: 'car' },
    emergencyContact: { name: '林晓', phone: '13800000103' },
  };
}

/** 带出行信息和行程卡的演示状态，时钟从 DEMO_START、真实时间 0 开始 */
export function makeState(card: Partial<TripCard> | null = {}, now = 0): DemoState {
  const state = createInitialState({ baseDemo: DEMO_START, now });
  state.request = makeRequest();
  if (card) state.tripCard = makeTripCard(card);
  return state;
}
