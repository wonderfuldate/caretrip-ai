// 出行信息的整理和校验（前后端共用的纯函数，需求 2；design.md Property 2）。
// - TripRequestInputSchema 只做整理：字符串去首尾空格、空字符串视为未填、数字可以是数字或数字字符串；
//   类型不对的字段按未填（数字字段按“不是数字”）处理，所以它不会抛错，校验规则全部在 validateTripRequest 中。
// - validateTripRequest 一次给出所有字段的问题，键是字段路径（如 elders.0.phone、departDate、pickup.name），
//   值是给子女看的中文提示；前端在对应字段旁显示，后端 /api/trip-request 用同一个函数再校验一次。
import { z } from 'zod';
import { addDays, diffDays, isValidDate } from './time';
import type { Elder, ProfileItem, TripRequest } from './types';

/** 未填写从家到出发站或机场的时间时，方案按 60 分钟估算并注明“按默认值估算”（需求 2.8） */
export const DEFAULT_HOME_TO_STATION_MIN = 60;

export const MAX_ELDERS = 2;
export const ELDER_AGE_RANGE = { min: 40, max: 110 } as const;
export const TRIP_DAYS_RANGE = { min: 1, max: 15 } as const;
export const HOME_TO_STATION_RANGE = { min: 5, max: 300 } as const;
export const BUDGET_RANGE = { min: 500, max: 200_000 } as const;
export const NOTE_MAX_LENGTH = 200;

const PHONE_RE = /^\d{11}$/;
/** 长辈编号会出现在画像和追问记录的键中（elderId:dimension），只允许这些字符 */
const ELDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** 会讲的语言或方言：代码 → 名称；不在表中的按原文显示（如直接填“潮汕话”） */
export const DIALECT_NAMES: Readonly<Record<string, string>> = { yue: '粤语', cmn: '普通话' };

export function dialectName(code: string): string {
  return DIALECT_NAMES[code] ?? code;
}

/** 两位长辈的合称：称呼成对时用合称（爸爸、妈妈 → 爸妈），否则用“和”连接 */
const PAIR_TITLES: readonly (readonly [string, string, string])[] = [
  ['爸爸', '妈妈', '爸妈'],
  ['爷爷', '奶奶', '爷爷奶奶'],
  ['外公', '外婆', '外公外婆'],
  ['姥爷', '姥姥', '姥姥姥爷'],
  ['公公', '婆婆', '公公婆婆'],
];

/** 出行长辈的称呼：1 位时为本人称呼（如 妈妈），2 位时为合称（如 爸妈）；没有称呼时为“长辈” */
export function eldersTitle(elders: readonly Pick<Elder, 'title'>[]): string {
  const titles = elders.map((e) => e.title.trim()).filter((t) => t !== '');
  if (titles.length === 0) return '长辈';
  if (titles.length === 1) return titles[0]!;
  if (titles.length === 2) {
    const pair = PAIR_TITLES.find(([a, b]) => titles.includes(a) && titles.includes(b));
    if (pair) return pair[2];
  }
  return titles.join('和');
}

export function isPhone(s: string): boolean {
  return PHONE_RE.test(s);
}

// ---------------------------------------------------------------------------
// 表单输入的整理
// ---------------------------------------------------------------------------

function toText(v: unknown): unknown {
  if (v === null || v === undefined) return undefined;
  const s = typeof v === 'number' && Number.isFinite(v) ? String(v) : v;
  if (typeof s !== 'string') return s;
  const t = s.trim();
  return t === '' ? undefined : t;
}

function toNumber(v: unknown): unknown {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'string') {
    const t = v.trim();
    return t === '' ? undefined : Number(t);
  }
  return v;
}

/** 文字：去首尾空格，空字符串为 undefined；不是文字时按未填处理 */
const Text = z.preprocess(toText, z.string().optional()).catch(undefined);
/** 数字：数字或数字字符串，空为 undefined；不是数字时为 NaN（由校验规则提示） */
const Num = z.preprocess(toNumber, z.number().optional()).catch(Number.NaN);
const Bool = z.boolean().optional().catch(undefined);
const oneOf = <const T extends readonly [string, ...string[]]>(values: T) =>
  z.preprocess(toText, z.enum(values).optional()).catch(undefined);

export const ElderInputSchema = z
  .object({
    /** 不填时按顺序生成 elder-1、elder-2 */
    id: Text,
    title: Text,
    name: Text,
    age: Num,
    phone: Text,
    idNo: Text,
    dialect: Text,
    isPrimary: Bool,
  })
  .catch({});

/** 出行信息表单的输入，结构与 shared/types.ts 的 TripRequest 一致，所有字段都可以先不填 */
export const TripRequestInputSchema = z
  .object({
    childTitle: Text,
    packageType: oneOf(['gift', 'visit']),
    elders: z.array(ElderInputSchema).optional().catch(undefined),
    origin: Text,
    destination: Text,
    aiRecommend: Bool,
    departDate: Text,
    returnDate: Text,
    days: Num,
    homeToStationMin: Num,
    budget: Num,
    pickup: z
      .object({ type: oneOf(['family', 'car', 'none']), name: Text, phone: Text })
      .optional()
      .catch(undefined),
    emergencyContact: z.object({ name: Text, phone: Text }).optional().catch(undefined),
    note: Text,
  })
  .catch({});

export type TripRequestInput = z.output<typeof TripRequestInputSchema>;
export type ElderInput = z.output<typeof ElderInputSchema>;

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

/** 可选城市（即 Dataset.listCities() 的结果，这里只用到这几个字段） */
export interface TripCityOption {
  city: string;
  /** 是否预置目的地 */
  isDestination: boolean;
  railStations: readonly unknown[];
  airports: readonly unknown[];
}

export interface TripRequestContext {
  /** 演示时钟当天 YYYY-MM-DD */
  today: string;
  cities: readonly TripCityOption[];
}

/** 字段路径 → 中文提示 */
export type TripRequestErrors = Record<string, string>;

export type TripRequestValidation = { ok: true; value: TripRequest } | { ok: false; errors: TripRequestErrors };

const isInt = (n: number) => Number.isInteger(n);
const inRange = (n: number, r: { min: number; max: number }) => n >= r.min && n <= r.max;

/**
 * 校验出行信息。通过时 value 是整理好的 TripRequest：
 * - 只填游玩天数时补出 returnDate = departDate + days − 1；
 * - 孝心旅行选择“让 AI 推荐”时不带 destination；探亲出行的 aiRecommend 一律为 false；
 * - 只有 1 位长辈且没有指定主联系人时，把这位设为主联系人；
 * - pickup.type 未填时，探亲出行按 family、孝心旅行按 car；type 为 none 时不带接站人。
 */
export function validateTripRequest(input: unknown, context: TripRequestContext): TripRequestValidation {
  const f = TripRequestInputSchema.parse(input ?? {});
  const errors: TripRequestErrors = {};
  const fail = (path: string, message: string) => {
    if (!(path in errors)) errors[path] = message;
  };
  const required = (path: string, value: string | undefined, message: string): string => {
    if (value === undefined) fail(path, message);
    return value ?? '';
  };
  const phone = (path: string, value: string | undefined, label: string): string => {
    if (value === undefined) fail(path, `请填写${label}`);
    else if (!isPhone(value)) fail(path, `${label}应为 11 位数字`);
    return value ?? '';
  };

  // 套餐和下单人
  const packageType = f.packageType;
  if (packageType === undefined) fail('packageType', '请选择套餐类型');
  const childTitle = required('childTitle', f.childTitle, '请填写您在长辈那里的称呼，如 女儿');

  // 出行长辈
  const rawElders = f.elders ?? [];
  if (rawElders.length === 0) fail('elders', '请至少填写 1 位出行长辈');
  else if (rawElders.length > MAX_ELDERS) fail('elders', `最多填写 ${MAX_ELDERS} 位出行长辈`);
  const seenIds = new Set<string>();
  const elders: Elder[] = rawElders.map((e, i) => {
    const p = `elders.${i}`;
    const id = e.id ?? `elder-${i + 1}`;
    if (!ELDER_ID_RE.test(id)) fail(`${p}.id`, '长辈编号只能包含字母、数字、-、_ 和 .');
    else if (seenIds.has(id)) fail(`${p}.id`, '长辈编号重复');
    seenIds.add(id);
    const title = required(`${p}.title`, e.title, '请填写称呼，如 妈妈');
    const name = required(`${p}.name`, e.name, '请填写姓名');
    const elderPhone = phone(`${p}.phone`, e.phone, '手机号');
    const dialect = required(`${p}.dialect`, e.dialect, '请选择会讲的语言或方言');
    if (e.age !== undefined && !(isInt(e.age) && inRange(e.age, ELDER_AGE_RANGE))) {
      fail(`${p}.age`, `年龄应为 ${ELDER_AGE_RANGE.min}～${ELDER_AGE_RANGE.max} 的整数`);
    }
    return {
      id,
      title,
      name,
      ...(e.age !== undefined ? { age: e.age } : {}),
      phone: elderPhone,
      ...(e.idNo !== undefined ? { idNo: e.idNo } : {}),
      dialect,
      isPrimary: e.isPrimary === true,
    };
  });
  const primaryCount = elders.filter((e) => e.isPrimary).length;
  if (elders.length === 1 && primaryCount === 0) elders[0]!.isPrimary = true;
  else if (elders.length > 1 && primaryCount === 0) fail('elders', '请指定 1 位主联系人（接收行程卡）');
  else if (primaryCount > 1) fail('elders', '主联系人只能有 1 位');

  // 出发地和目的地
  const cityByName = new Map(context.cities.map((c) => [c.city, c] as const));
  const findCity = (name: string) => cityByName.get(name) ?? cityByName.get(name.replace(/市$/, ''));
  const aiRecommend = packageType === 'gift' && f.aiRecommend === true;

  let origin = '';
  if (f.origin === undefined) fail('origin', '请选择出发地');
  else {
    const c = findCity(f.origin);
    if (!c || c.railStations.length + c.airports.length === 0) fail('origin', '请从可选城市中选择出发地（需要有高铁站或机场）');
    else origin = c.city;
  }

  let destination: string | undefined;
  if (!aiRecommend) {
    if (f.destination === undefined) {
      fail('destination', packageType === 'gift' ? '请选择目的地，或选择“让 AI 推荐”' : '请选择目的地');
    } else {
      const c = findCity(f.destination);
      if (!c || !c.isDestination) fail('destination', '请从可选的目的地中选择');
      else if (c.city === origin) fail('destination', '目的地不能和出发地相同');
      else destination = c.city;
    }
  }

  // 日期和天数
  const departDate = f.departDate;
  /** 格式正确的去程日期、返程日期和天数（不正确时为 undefined，用于后面的联动检查） */
  const depart = departDate !== undefined && isValidDate(departDate) ? departDate : undefined;
  if (departDate === undefined) fail('departDate', '请选择去程日期');
  else if (depart === undefined) fail('departDate', '日期格式应为 YYYY-MM-DD');
  else if (!isValidDate(context.today) || diffDays(depart, context.today) < 0) {
    fail('departDate', `去程日期不能早于今天（${context.today}）`);
  }

  let returnDate = f.returnDate;
  const ret = returnDate !== undefined && isValidDate(returnDate) ? returnDate : undefined;
  if (returnDate !== undefined) {
    if (ret === undefined) fail('returnDate', '日期格式应为 YYYY-MM-DD');
    else if (depart !== undefined && diffDays(ret, depart) < 0) fail('returnDate', '返程日期不能早于去程日期');
  }
  const days = f.days;
  const validDays = days !== undefined && isInt(days) && inRange(days, TRIP_DAYS_RANGE) ? days : undefined;
  if (days !== undefined && validDays === undefined) {
    fail('days', `游玩天数应为 ${TRIP_DAYS_RANGE.min}～${TRIP_DAYS_RANGE.max} 的整数`);
  }
  if (returnDate === undefined && days === undefined) {
    fail('returnDate', '请填写返程日期或游玩天数');
    fail('days', '请填写返程日期或游玩天数');
  }
  if (depart !== undefined && ret !== undefined && validDays !== undefined) {
    const expected = diffDays(ret, depart) + 1;
    if (expected >= 1 && validDays !== expected) fail('days', `游玩天数与返程日期不一致（按日期算是 ${expected} 天）`);
  }
  if (depart !== undefined && returnDate === undefined && validDays !== undefined) returnDate = addDays(depart, validDays - 1);

  // 其他行程信息
  const homeToStationMin = f.homeToStationMin;
  if (homeToStationMin !== undefined && !(isInt(homeToStationMin) && inRange(homeToStationMin, HOME_TO_STATION_RANGE))) {
    fail('homeToStationMin', `从家到出发站的时间应为 ${HOME_TO_STATION_RANGE.min}～${HOME_TO_STATION_RANGE.max} 分钟的整数`);
  }
  const budget = f.budget;
  if (budget !== undefined && !(Number.isFinite(budget) && inRange(budget, BUDGET_RANGE))) {
    fail('budget', `预算应在 ${BUDGET_RANGE.min}～${BUDGET_RANGE.max} 元之间`);
  }
  const note = f.note;
  if (note !== undefined && Array.from(note).length > NOTE_MAX_LENGTH) fail('note', `补充说明不能超过 ${NOTE_MAX_LENGTH} 字`);

  // 接站安排
  const pickupType = f.pickup?.type ?? (packageType === 'visit' ? 'family' : packageType === 'gift' ? 'car' : 'none');
  const pickupName = f.pickup?.name;
  const pickupPhone = f.pickup?.phone;
  if (packageType === 'visit') {
    if (pickupType !== 'family') fail('pickup.type', '探亲出行由家人接站，请填写接站人');
    required('pickup.name', pickupName, '请填写接站人姓名');
    phone('pickup.phone', pickupPhone, '接站人手机号');
  } else if (pickupType !== 'none' && pickupPhone !== undefined && !isPhone(pickupPhone)) {
    fail('pickup.phone', '接站人手机号应为 11 位数字');
  }

  // 紧急联系人（前端默认填下单的子女）
  const emergencyName = required('emergencyContact.name', f.emergencyContact?.name, '请填写紧急联系人姓名');
  const emergencyPhone = phone('emergencyContact.phone', f.emergencyContact?.phone, '紧急联系人手机号');

  if (Object.keys(errors).length > 0 || packageType === undefined || departDate === undefined) {
    return { ok: false, errors };
  }

  const value: TripRequest = {
    childTitle,
    packageType,
    elders,
    origin,
    ...(destination !== undefined ? { destination } : {}),
    aiRecommend,
    departDate,
    ...(returnDate !== undefined ? { returnDate } : {}),
    ...(days !== undefined ? { days } : {}),
    ...(homeToStationMin !== undefined ? { homeToStationMin } : {}),
    ...(budget !== undefined ? { budget } : {}),
    pickup: {
      type: pickupType,
      ...(pickupType !== 'none' && pickupName !== undefined ? { name: pickupName } : {}),
      ...(pickupType !== 'none' && pickupPhone !== undefined ? { phone: pickupPhone } : {}),
    },
    emergencyContact: { name: emergencyName, phone: emergencyPhone },
    ...(note !== undefined ? { note } : {}),
  };
  return { ok: true, value };
}

// ---------------------------------------------------------------------------
// 表单生成的初始画像
// ---------------------------------------------------------------------------

/**
 * 根据出行信息生成初始画像（来源 form）：每位长辈一条会讲的语言或方言（如 妈妈 → “会讲粤语”），
 * 有同行长辈时在主联系人名下加一条同行（如 “和爸爸一起出行”）。补充说明 note 不自动拆分。
 * 画像按长辈分组展示，所以 text 中不再重复称呼。
 */
export function profileFromTripRequest(request: TripRequest): ProfileItem[] {
  const items: ProfileItem[] = request.elders.map((e) => ({
    id: `form-${e.id}-language`,
    elderId: e.id,
    dimension: 'language',
    text: `会讲${dialectName(e.dialect)}`,
    source: 'form',
  }));
  if (request.elders.length > 1) {
    const primary = request.elders.find((e) => e.isPrimary) ?? request.elders[0]!;
    const others = request.elders.filter((e) => e !== primary).map((e) => e.title);
    items.push({
      id: `form-${primary.id}-companion`,
      elderId: primary.id,
      dimension: 'companion',
      text: `和${others.join('、')}一起出行`,
      source: 'form',
    });
  }
  return items;
}
