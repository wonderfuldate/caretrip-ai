// Feature: xiaoxing-elder-travel, Property 15: 状态快照往返
// For any 演示状态，写入快照文件再读出后，得到的状态与原状态相等。
// **Validates: Requirements 19.6, 25.7**
//
// Feature: xiaoxing-elder-travel, Property 16: 一键重置
// For any 操作序列，执行一键重置后的演示状态都与初始状态相同（版本号和语音缓存除外）。
// **Validates: Requirements 20.6**
//
// 两条属性都直接针对 StateStore：Property 15 经过真实的 state.json 写入和读取；
// Property 16 按 /api/demo/reset 的做法用 createInitialState(同样参数) 重置（也覆盖 reset() 用工厂的写法），
// 并检查重置后的快照在重启后仍是初始状态。语音缓存在 data/tts-cache 目录，不在 DemoState 里。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addDays, fromMinutes, MINUTES_PER_DAY } from '../../shared/time';
import {
  CARE_DIMENSIONS,
  type CareDimension,
  type CareQuestion,
  type ChatMessage,
  type DayPlan,
  type DemoState,
  type Elder,
  type Leg,
  type LegGuide,
  type LineItem,
  type Mode,
  type Notification,
  type PickupMessage,
  type Plan,
  type PlanService,
  type ProfileItem,
  type Reminder,
  type Slot,
  type StepGuide,
  type SubOrder,
  type TimelineEntry,
  type TripCard,
  type TripRequest,
} from '../../shared/types';
import { FEATURE_KEYS } from '../config';
import { createInitialState, openStateStore, STATE_FILE_NAME, StateStore, type Logger } from './store';

const RUNS = { numRuns: 100 };
/** 文件读写较慢，给每个属性留足时间 */
const TIMEOUT_MS = 120_000;
/** 生成普通对象（JSON.parse 和 structuredClone 得到的都是普通对象） */
const NP = { noNullPrototype: true } as const;

// ---------------------------------------------------------------------------
// 生成器：结构合法的 DemoState。列表长度都很小，控制每次写入的数据量
// ---------------------------------------------------------------------------

/**
 * 文本的组成单元：中文和粤语用字、全角标点、各种引号、反斜杠、换行和控制字符、
 * emoji（含 ZWJ 组合、肤色、国旗、单独的代理项）、JSON 特殊字符，再混入任意字素。
 */
const TEXT_UNITS = [
  '妈', '爸', '女', '儿', '北', '京', '广', '州', '高', '铁', '站', '出', '门', '吃', '药', '粤', '语', '嘅', '咗',
  '，', '。', '？', '！', '、', '…', '\u3000',
  '"', "'", '`', '“', '”', '‘', '’', '「', '」', '\\', '/',
  '\n', '\r', '\t', '\u0000', '\u001f', '\u2028', '\u2029', '\uFEFF',
  '😀', '🚄', '✈️', '🧳', '💊', '👨‍👩‍👧', '👍🏽', '🇨🇳', '\uD83D',
  '{', '}', '[', ']', ':', ',', '<', '>', '&', ' ', 'a', 'Z', '0', '9',
];
const textUnitArb = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom(...TEXT_UNITS) },
  { weight: 1, arbitrary: fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }) },
);
const textArb = fc.string({ unit: textUnitArb, maxLength: 12 });
const asciiIdArb = fc.string({ unit: fc.constantFrom(...'abcxyz0123456789-_:'.split('')), minLength: 1, maxLength: 8 });
const idArb = fc.oneof(asciiIdArb, fc.string({ unit: textUnitArb, minLength: 1, maxLength: 4 }));
const audioUrlArb = asciiIdArb.map((id) => `/media/tts/${id}.mp3`);

const dateArb = fc.integer({ min: 0, max: 365 }).map((n) => addDays('2026-01-01', n));
const timeArb = fc.integer({ min: 0, max: MINUTES_PER_DAY - 1 }).map(fromMinutes);
/** 带偏移的 ISO 时间：北京时间、其他偏移和 toISOString 的毫秒写法 */
const isoArb = fc.oneof(
  fc
    .tuple(dateArb, timeArb, fc.constantFrom('+08:00', 'Z', '-05:00', '+09:30'))
    .map(([d, t, off]) => `${d}T${t}:00${off}`),
  fc
    .date({ min: new Date('2026-01-01T00:00:00Z'), max: new Date('2027-12-31T23:59:59Z'), noInvalidDate: true })
    .map((d) => d.toISOString()),
);
const realMsArb = fc.integer({ min: 0, max: 4_102_444_800_000 });
const phoneArb = fc.integer({ min: 13_000_000_000, max: 19_999_999_999 }).map(String);
const moneyArb = fc.integer({ min: 0, max: 200_000 });
const modeArb = fc.constantFrom<Mode>('train', 'flight');
const dimensionArb = fc.constantFrom<CareDimension>(...CARE_DIMENSIONS);

const elderArb: fc.Arbitrary<Elder> = fc.record(
  {
    id: idArb,
    title: textArb,
    name: textArb,
    age: fc.integer({ min: 50, max: 100 }),
    phone: phoneArb,
    idNo: fc.integer({ min: 0, max: 999_999_999 }).map((n) => `44010119${String(n).padStart(9, '0')}X`),
    dialect: fc.constantFrom('yue', 'mandarin', 'wu', 'min'),
    isPrimary: fc.boolean(),
  },
  { requiredKeys: ['id', 'title', 'name', 'phone', 'dialect', 'isPrimary'], ...NP },
);

const requestArb: fc.Arbitrary<TripRequest> = fc.record(
  {
    childTitle: textArb,
    packageType: fc.constantFrom<TripRequest['packageType']>('gift', 'visit'),
    elders: fc.array(elderArb, { minLength: 1, maxLength: 2 }),
    origin: textArb,
    destination: textArb,
    aiRecommend: fc.boolean(),
    departDate: dateArb,
    returnDate: dateArb,
    days: fc.integer({ min: 1, max: 10 }),
    homeToStationMin: fc.integer({ min: 0, max: 180 }),
    budget: moneyArb,
    pickup: fc.record(
      {
        type: fc.constantFrom<TripRequest['pickup']['type']>('family', 'car', 'none'),
        name: textArb,
        phone: phoneArb,
      },
      { requiredKeys: ['type'], ...NP },
    ),
    emergencyContact: fc.record({ name: textArb, phone: phoneArb }, NP),
    note: textArb,
  },
  {
    requiredKeys: ['childTitle', 'packageType', 'elders', 'origin', 'aiRecommend', 'departDate', 'pickup', 'emergencyContact'],
    ...NP,
  },
);

const profileArb: fc.Arbitrary<ProfileItem> = fc.record(
  {
    id: idArb,
    elderId: idArb,
    dimension: dimensionArb,
    text: textArb,
    source: fc.constantFrom<ProfileItem['source']>('form', 'answer', 'inferred'),
  },
  NP,
);

const questionArb: fc.Arbitrary<CareQuestion> = fc.record(
  {
    id: idArb,
    elderId: idArb,
    dimension: dimensionArb,
    text: textArb,
    options: fc.array(textArb, { maxLength: 3 }),
  },
  { requiredKeys: ['id', 'dimension', 'text', 'options'], ...NP },
);

const careKeyArb = fc.tuple(idArb, dimensionArb).map(([elderId, dim]) => `${elderId}:${dim}`);

const legArb: fc.Arbitrary<Leg> = fc.record(
  {
    id: idArb,
    direction: fc.constantFrom<Leg['direction']>('outbound', 'return'),
    mode: modeArb,
    productId: idArb,
    fromId: idArb,
    toId: idArb,
    departAt: isoArb,
    arriveAt: isoArb,
    seatClass: textArb,
    seatPref: textArb,
    fromName: textArb,
    toName: textArb,
    fromTerminal: textArb,
    toTerminal: textArb,
    carrier: textArb,
    durationMin: fc.integer({ min: 30, max: 1500 }),
    seatClassName: textArb,
    price: moneyArb,
  },
  {
    requiredKeys: [
      'id',
      'direction',
      'mode',
      'productId',
      'fromId',
      'toId',
      'departAt',
      'arriveAt',
      'seatClass',
      'fromName',
      'toName',
      'carrier',
      'durationMin',
      'seatClassName',
      'price',
    ],
    ...NP,
  },
);

const slotArb: fc.Arbitrary<Slot> = fc.record(
  {
    start: timeArb,
    end: timeArb,
    kind: fc.constantFrom<Slot['kind']>('attraction', 'meal', 'rest', 'medicine', 'transit', 'hotel', 'free'),
    attractionId: idArb,
    text: textArb,
    walkLevel: fc.constantFrom<NonNullable<Slot['walkLevel']>>('low', 'mid', 'high'),
    localTransport: fc.record(
      { mode: textArb, minutes: fc.integer({ min: 0, max: 180 }), cost: fc.integer({ min: 0, max: 500 }) },
      NP,
    ),
    attractionName: textArb,
    aids: fc.array(textArb, { maxLength: 2 }),
    ticketNote: textArb,
  },
  { requiredKeys: ['start', 'kind', 'text'], ...NP },
);

const dayPlanArb: fc.Arbitrary<DayPlan> = fc.record(
  { date: dateArb, title: textArb, slots: fc.array(slotArb, { maxLength: 3 }) },
  NP,
);

const lineItemArb: fc.Arbitrary<LineItem> = fc
  .record(
    {
      category: fc.constantFrom<LineItem['category']>(
        'train',
        'flight',
        'hotel',
        'ticket',
        'aid',
        'service',
        'car',
        'aiService',
      ),
      refId: idArb,
      name: textArb,
      unitPrice: fc.integer({ min: 0, max: 5000 }),
      qty: fc.integer({ min: 1, max: 6 }),
      date: dateArb,
    },
    { requiredKeys: ['category', 'refId', 'name', 'unitPrice', 'qty'], ...NP },
  )
  .map((item) => ({ ...item, amount: item.unitPrice * item.qty }));

const planServiceArb: fc.Arbitrary<PlanService> = fc.record(
  {
    id: idArb,
    type: fc.constantFrom<PlanService['type']>('guide', 'wheelchair', 'luggage', 'priority', 'car'),
    name: textArb,
    stationId: idArb,
    meetPoint: textArb,
    price: moneyArb,
  },
  NP,
);

const planArb: fc.Arbitrary<Plan> = fc.record(
  {
    destination: textArb,
    travelers: fc.integer({ min: 1, max: 2 }),
    legs: fc.array(legArb, { maxLength: 2 }),
    serviceIds: fc.array(idArb, { maxLength: 3 }),
    services: fc.array(planServiceArb, { maxLength: 2 }),
    pickup: fc.record(
      {
        type: fc.constantFrom<'family' | 'car'>('family', 'car'),
        serviceId: idArb,
        name: textArb,
        phone: phoneArb,
        meetPoint: textArb,
        meetAt: isoArb,
        car: fc.record(
          { vehicle: textArb, driverTitle: textArb, driverPhone: phoneArb, plate: textArb, pickupPoint: textArb },
          NP,
        ),
      },
      { requiredKeys: ['type', 'name', 'meetPoint', 'meetAt'], ...NP },
    ),
    hotel: fc.record(
      {
        hotelId: idArb,
        roomTypeId: idArb,
        nights: fc.integer({ min: 1, max: 9 }),
        rooms: fc.integer({ min: 1, max: 2 }),
        name: textArb,
        roomName: textArb,
        address: textArb,
        areaName: textArb,
        metro: textArb,
        elderTagNames: fc.array(textArb, { maxLength: 3 }),
        pricePerNight: moneyArb,
        checkIn: dateArb,
        checkOut: dateArb,
      },
      NP,
    ),
    days: fc.array(dayPlanArb, { maxLength: 2 }),
    leaveAt: isoArb,
    leaveAtDefaulted: fc.boolean(),
    lineItems: fc.array(lineItemArb, { maxLength: 4 }),
    total: moneyArb,
    overBudget: moneyArb,
  },
  {
    requiredKeys: [
      'destination',
      'travelers',
      'legs',
      'serviceIds',
      'services',
      'days',
      'leaveAt',
      'leaveAtDefaulted',
      'lineItems',
      'total',
    ],
    ...NP,
  },
);

const stepGuideArb: fc.Arbitrary<StepGuide> = fc.record(
  { key: idArb, title: textArb, mandarin: textArb, dialect: textArb, audioUrl: audioUrlArb },
  { requiredKeys: ['key', 'title', 'mandarin', 'dialect'], ...NP },
);

const legGuideArb: fc.Arbitrary<LegGuide> = fc.record(
  {
    legId: idArb,
    mode: modeArb,
    direction: fc.constantFrom<LegGuide['direction']>('outbound', 'return'),
    productId: idArb,
    fromName: textArb,
    toName: textArb,
    departAt: isoArb,
    arriveAt: isoArb,
    leaveAt: isoArb,
    seatText: textArb,
    steps: fc.array(stepGuideArb, { minLength: 6, maxLength: 6 }),
    current: fc.integer({ min: 0, max: 6 }),
    delayMin: fc.integer({ min: 0, max: 240 }),
  },
  NP,
);

const reminderArb: fc.Arbitrary<Reminder> = fc.record(
  {
    id: idArb,
    kind: fc.oneof(
      fc.constantFrom('eve', 'leave', 'medicine', 'stretch', 'arriving', 'dayLeave', 'meal', 'nap', 'backHotel'),
      textArb,
    ),
    triggerAt: isoArb,
    mandarin: textArb,
    dialect: textArb,
    audioUrl: audioUrlArb,
    status: fc.constantFrom<Reminder['status']>('scheduled', 'shown', 'acked', 'skipped'),
  },
  { requiredKeys: ['id', 'kind', 'triggerAt', 'mandarin', 'dialect', 'status'], ...NP },
);

const tripCardArb: fc.Arbitrary<TripCard> = fc.record(
  {
    orderId: idArb,
    primaryElderId: idArb,
    message: fc.record(
      { kind: fc.constantFrom<'text' | 'voice'>('text', 'voice'), text: textArb, audioUrl: audioUrlArb },
      { requiredKeys: ['kind'], ...NP },
    ),
    legs: fc.array(legGuideArb, { maxLength: 2 }),
    days: fc.array(dayPlanArb, { maxLength: 2 }),
    reminders: fc.array(reminderArb, { maxLength: 3 }),
    faq: fc.array(
      fc.record(
        {
          id: idArb,
          label: textArb,
          question: textArb,
          answerKey: textArb,
          date: dateArb,
          answerMandarin: textArb,
          answerDialect: textArb,
          audioUrl: audioUrlArb,
        },
        { requiredKeys: ['id', 'label', 'question', 'answerKey', 'answerMandarin', 'answerDialect'], ...NP },
      ),
      { maxLength: 2 },
    ),
    overview: fc.record({ mandarin: textArb, dialect: textArb, audioUrl: audioUrlArb }, { requiredKeys: ['mandarin', 'dialect'], ...NP }),
    dayCards: fc.array(
      fc.record(
        { date: dateArb, title: textArb, mandarin: textArb, dialect: textArb, audioUrl: audioUrlArb },
        { requiredKeys: ['date', 'title', 'mandarin', 'dialect'], ...NP },
      ),
      { maxLength: 2 },
    ),
    pickupMessage: fc.record({ to: textArb, text: textArb }, NP),
    compiled: fc.record({ dialectDone: fc.boolean(), audioDone: fc.boolean() }, NP),
    delivered: fc.boolean(),
    opened: fc.boolean(),
    locationConsent: fc.boolean(),
    tripEnded: fc.boolean(),
  },
  {
    requiredKeys: [
      'orderId',
      'primaryElderId',
      'legs',
      'days',
      'reminders',
      'faq',
      'overview',
      'dayCards',
      'compiled',
      'delivered',
      'opened',
      'tripEnded',
    ],
    ...NP,
  },
);

const chatArb: fc.Arbitrary<ChatMessage> = fc.record(
  { role: fc.constantFrom<ChatMessage['role']>('child', 'assistant', 'progress'), text: textArb, at: isoArb },
  NP,
);

const subOrderArb: fc.Arbitrary<SubOrder> = fc.record(
  {
    category: fc.constantFrom<SubOrder['category']>('train', 'flight', 'hotel', 'ticket', 'aid', 'service', 'car', 'aiService'),
    categoryName: textArb,
    refId: idArb,
    name: textArb,
    unitPrice: moneyArb,
    qty: fc.integer({ min: 1, max: 6 }),
    amount: moneyArb,
    date: dateArb,
    nights: fc.integer({ min: 1, max: 9 }),
    rooms: fc.integer({ min: 1, max: 3 }),
  },
  { requiredKeys: ['category', 'categoryName', 'refId', 'name', 'unitPrice', 'qty', 'amount'], ...NP },
);

const orderArb: fc.Arbitrary<NonNullable<DemoState['order']>> = fc.record(
  {
    id: idArb,
    status: fc.constant<'paid'>('paid'),
    paidAt: isoArb,
    total: moneyArb,
    packageType: fc.constantFrom<TripRequest['packageType']>('gift', 'visit'),
    packageName: textArb,
    subOrders: fc.array(subOrderArb, { maxLength: 3 }),
  },
  NP,
);

const timelineArb: fc.Arbitrary<TimelineEntry> = fc.record(
  {
    id: idArb,
    at: isoArb,
    text: textArb,
    source: fc.constantFrom<TimelineEntry['source']>('location', 'elder', 'demo'),
  },
  NP,
);

const notificationArb: fc.Arbitrary<Notification> = fc.record(
  {
    id: idArb,
    kind: fc.oneof(fc.constantFrom('delay', 'help', 'arrived', 'checkin'), textArb),
    text: textArb,
    at: isoArb,
    handled: fc.boolean(),
    actions: fc.array(textArb, { maxLength: 3 }),
  },
  { requiredKeys: ['id', 'kind', 'text', 'at', 'handled'], ...NP },
);

const pickupMessageArb: fc.Arbitrary<PickupMessage> = fc.record({ at: isoArb, to: textArb, text: textArb }, NP);

/** 功能名：各功能的 key 和其他合法标识符（不含 __proto__ 这类特殊名字） */
const featureKeyArb = fc.oneof(fc.constantFrom(...FEATURE_KEYS), fc.stringMatching(/^[a-z][a-zA-Z0-9]{0,7}$/));
const modelIdArb = fc.oneof(fc.constantFrom('gpt-6.1-sol', 'gpt-4o', 'qwen-max', 'sensevoice', 'edge', 'browser'), textArb);
const modelOverridesArb = fc.dictionary(featureKeyArb, modelIdArb, { maxKeys: 4, ...NP });

/** 演示时钟：倍速 0（暂停）～600，包括非整数 */
const clockArb: fc.Arbitrary<DemoState['clock']> = fc.record(
  {
    baseDemo: isoArb,
    baseReal: realMsArb,
    speed: fc.oneof(fc.constantFrom(0, 1, 2, 10, 60, 600), fc.double({ min: 0, max: 600, noNaN: true })),
  },
  NP,
);

const demoStateArb: fc.Arbitrary<DemoState> = fc.record(
  {
    version: fc.nat({ max: 1_000_000 }),
    clock: clockArb,
    request: requestArb,
    chat: fc.array(chatArb, { maxLength: 4 }),
    profile: fc.array(profileArb, { maxLength: 3 }),
    careAsked: fc.record(
      { answered: fc.array(careKeyArb, { maxLength: 3 }), skipped: fc.array(careKeyArb, { maxLength: 3 }) },
      NP,
    ),
    pendingQuestions: fc.array(questionArb, { maxLength: 2 }),
    plan: planArb,
    order: orderArb,
    tripCard: tripCardArb,
    timeline: fc.array(timelineArb, { maxLength: 4 }),
    notifications: fc.array(notificationArb, { maxLength: 3 }),
    pickupMessages: fc.array(pickupMessageArb, { maxLength: 2 }),
    modelOverrides: modelOverridesArb,
  },
  {
    requiredKeys: [
      'version',
      'clock',
      'chat',
      'profile',
      'careAsked',
      'pendingQuestions',
      'timeline',
      'notifications',
      'pickupMessages',
      'modelOverrides',
    ],
    ...NP,
  },
);

// ---------------------------------------------------------------------------
// 操作序列：演示中会发生的各种状态修改，包括中途失败的修改
// ---------------------------------------------------------------------------

type Op =
  | { kind: 'chat'; message: ChatMessage }
  | { kind: 'profile'; item: ProfileItem }
  | { kind: 'careAsked'; key: string; skipped: boolean }
  | { kind: 'questions'; questions: CareQuestion[] }
  | { kind: 'request'; request: TripRequest }
  | { kind: 'clearRequest' }
  | { kind: 'plan'; plan: Plan }
  | { kind: 'order'; order: NonNullable<DemoState['order']> }
  | { kind: 'tripCard'; card: TripCard }
  | { kind: 'tripProgress'; reminderStatus: Reminder['status']; delayMin: number }
  | { kind: 'timeline'; entry: TimelineEntry }
  | { kind: 'notification'; notification: Notification }
  | { kind: 'handleNotifications' }
  | { kind: 'pickup'; message: PickupMessage }
  | { kind: 'model'; feature: string; model: string }
  | { kind: 'clearModel'; feature: string }
  | { kind: 'clock'; clock: DemoState['clock'] }
  | { kind: 'failing'; message: ChatMessage }
  | { kind: 'noop' };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  chatArb.map((message): Op => ({ kind: 'chat', message })),
  profileArb.map((item): Op => ({ kind: 'profile', item })),
  fc.tuple(careKeyArb, fc.boolean()).map(([key, skipped]): Op => ({ kind: 'careAsked', key, skipped })),
  fc.array(questionArb, { maxLength: 2 }).map((questions): Op => ({ kind: 'questions', questions })),
  requestArb.map((request): Op => ({ kind: 'request', request })),
  fc.constant<Op>({ kind: 'clearRequest' }),
  planArb.map((plan): Op => ({ kind: 'plan', plan })),
  orderArb.map((order): Op => ({ kind: 'order', order })),
  tripCardArb.map((card): Op => ({ kind: 'tripCard', card })),
  fc
    .tuple(fc.constantFrom<Reminder['status']>('shown', 'acked', 'skipped'), fc.integer({ min: 0, max: 120 }))
    .map(([reminderStatus, delayMin]): Op => ({ kind: 'tripProgress', reminderStatus, delayMin })),
  timelineArb.map((entry): Op => ({ kind: 'timeline', entry })),
  notificationArb.map((notification): Op => ({ kind: 'notification', notification })),
  fc.constant<Op>({ kind: 'handleNotifications' }),
  pickupMessageArb.map((message): Op => ({ kind: 'pickup', message })),
  fc.tuple(featureKeyArb, modelIdArb).map(([feature, model]): Op => ({ kind: 'model', feature, model })),
  featureKeyArb.map((feature): Op => ({ kind: 'clearModel', feature })),
  clockArb.map((clock): Op => ({ kind: 'clock', clock })),
  chatArb.map((message): Op => ({ kind: 'failing', message })),
  fc.constant<Op>({ kind: 'noop' }),
);

/** 执行一个操作；返回是否提交成功（失败的操作不改变状态和版本号） */
function applyOp(store: StateStore, original: Op): boolean {
  // 复制一份再放进状态，避免状态冻结时冻住 fast-check 生成的值
  const op = structuredClone(original);
  switch (op.kind) {
    case 'chat':
      store.update((d) => void d.chat.push(op.message));
      return true;
    case 'profile':
      store.update((d) => void d.profile.push(op.item));
      return true;
    case 'careAsked':
      store.update((d) => void (op.skipped ? d.careAsked.skipped : d.careAsked.answered).push(op.key));
      return true;
    case 'questions':
      store.update((d) => {
        d.pendingQuestions = op.questions;
      });
      return true;
    case 'request':
      store.update((d) => {
        d.request = op.request;
      });
      return true;
    case 'clearRequest':
      store.update((d) => {
        delete d.request;
      });
      return true;
    case 'plan':
      store.update((d) => {
        d.plan = op.plan;
      });
      return true;
    case 'order':
      store.update((d) => {
        d.order = op.order;
      });
      return true;
    case 'tripCard':
      store.update((d) => {
        d.tripCard = op.card;
      });
      return true;
    case 'tripProgress':
      store.update((d) => {
        const card = d.tripCard;
        if (!card) return;
        card.delivered = true;
        card.opened = true;
        const leg = card.legs[0];
        if (leg) {
          leg.current = Math.min(6, leg.current + 1);
          leg.delayMin = op.delayMin;
        }
        const reminder = card.reminders[0];
        if (reminder) reminder.status = op.reminderStatus;
      });
      return true;
    case 'timeline':
      store.update((d) => void d.timeline.push(op.entry));
      return true;
    case 'notification':
      store.update((d) => void d.notifications.push(op.notification));
      return true;
    case 'handleNotifications':
      store.update((d) => {
        for (const n of d.notifications) n.handled = true;
      });
      return true;
    case 'pickup':
      store.update((d) => void d.pickupMessages.push(op.message));
      return true;
    case 'model':
      store.update((d) => {
        d.modelOverrides[op.feature] = op.model;
      });
      return true;
    case 'clearModel':
      store.update((d) => {
        delete d.modelOverrides[op.feature];
      });
      return true;
    case 'clock':
      store.update((d) => {
        d.clock = op.clock;
      });
      return true;
    case 'failing':
      // 改了一半就出错：状态和版本号都不变
      expect(() =>
        store.update((d) => {
          d.chat.push(op.message);
          d.modelOverrides.planner = '改了一半';
          d.clock.speed = 600;
          throw new Error('模拟的修改失败');
        }),
      ).toThrow('模拟的修改失败');
      return false;
    case 'noop':
      store.update(() => {});
      return true;
  }
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

function collectingLogger(errors: string[]): Logger {
  return {
    log: () => {},
    warn: (...args: unknown[]) => void errors.push(args.map(String).join(' ')),
    error: (...args: unknown[]) => void errors.push(args.map(String).join(' ')),
  };
}

function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

describe('StateStore 属性测试', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'xiaoxing-store-prop-'));
  });

  afterEach(() => {
    removeDir(rootDir);
  });

  it(
    'Property 15: 状态快照往返——写入 state.json 再由新的 StateStore 恢复，状态（含版本号）深度相等',
    () => {
      fc.assert(
        fc.property(demoStateArb, (generated) => {
          // 每次运行用单独的目录，互不影响
          const runDir = mkdtempSync(join(rootDir, 'run-'));
          try {
            const errors: string[] = [];
            const logger = collectingLogger(errors);
            const { version, ...content } = generated;

            // 写入：从版本号为 version 的初始状态出发，一次 update 换成生成的内容，再立即写入
            const writer = new StateStore({
              state: createInitialState({ version, now: 0 }),
              file: join(runDir, STATE_FILE_NAME),
              logger,
            });
            writer.update((draft) => {
              Object.assign(draft, structuredClone(content));
            });
            writer.flush();
            const written = writer.get();
            expect(written).toStrictEqual({ ...generated, version: version + 1 });
            writer.close();

            // 读出：模拟进程重启后从同一目录恢复
            const reader = openStateStore({ dataDir: runDir, logger });
            expect(reader.load.reason).toBeUndefined();
            expect(reader.load.source).toBe('file');
            expect(reader.store.get()).toStrictEqual(written);
            expect(reader.store.version).toBe(written.version);
            reader.store.close();
            expect(errors).toEqual([]);
          } finally {
            removeDir(runDir);
          }
        }),
        RUNS,
      );
    },
    TIMEOUT_MS,
  );

  it(
    'Property 16: 一键重置——任意操作序列后重置，状态除版本号外与初始状态相同，版本号持续递增',
    () => {
      fc.assert(
        fc.property(
          fc.record({ baseDemo: isoArb, now: realMsArb }, NP),
          // 起始版本号：进程重启后从快照恢复，版本号不一定从 0 开始
          fc.nat({ max: 1000 }),
          fc.array(opArb, { maxLength: 12 }),
          // true：reset() 使用初始状态工厂；false：reset(next)，与 /api/demo/reset 的写法相同
          fc.boolean(),
          (params, startVersion, ops, useFactory) => {
            const runDir = mkdtempSync(join(rootDir, 'run-'));
            try {
              const errors: string[] = [];
              const logger = collectingLogger(errors);
              const store = new StateStore({
                state: createInitialState({ ...params, version: startVersion }),
                createInitial: () => createInitialState(params),
                file: join(runDir, STATE_FILE_NAME),
                logger,
              });
              const seen: number[] = [];
              store.subscribe((s) => void seen.push(s.version));

              let committed = 0;
              for (const op of ops) {
                if (applyOp(store, op)) committed += 1;
                expect(store.version).toBe(startVersion + committed);
              }

              const before = store.version;
              if (useFactory) store.reset();
              else store.reset(createInitialState(params));
              const after = store.get();

              // 除版本号外与初始状态相同：订单、对话、画像、通知、事件都清空，演示时钟恢复
              const { version: afterVersion, ...afterContent } = after;
              const { version: _initialVersion, ...initialContent } = createInitialState(params);
              expect(afterContent).toStrictEqual(initialContent);

              // 版本号单调递增：每次提交加一，重置也不归零
              expect(afterVersion).toBe(before + 1);
              expect(afterVersion).toBeGreaterThan(before);
              expect(seen).toStrictEqual(Array.from({ length: committed + 1 }, (_, i) => startVersion + 1 + i));

              // 重置后的状态写入快照：进程重启后仍是重置后的状态，旧数据不会回来
              store.close();
              const reopened = openStateStore({ dataDir: runDir, logger });
              expect(reopened.load.source).toBe('file');
              expect(reopened.store.get()).toStrictEqual(after);
              reopened.store.close();
              expect(errors).toEqual([]);
            } finally {
              removeDir(runDir);
            }
          },
        ),
        RUNS,
      );
    },
    TIMEOUT_MS,
  );
});
