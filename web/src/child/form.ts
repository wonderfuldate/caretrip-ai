// 出行信息填写页的表单模型（纯函数，任务 9.1；需求 2）。
// - TripForm 是界面上的取值（都是字符串或布尔），formToInput 把它整理成 shared/trip-request 的输入，
//   提交前用 validateTripRequest（与服务端同一套）校验；inputToForm 反过来，用于“填入示例”和修改已提交的出行信息。
// - 紧急联系人默认是下单的子女本人（需求 2.6）：emergencySelf 为 true 时用“您的姓名、手机号”，否则用另填的联系人。
// - 草稿存 localStorage：basedOn 记录编辑时状态里出行信息的指纹，与当前状态一致时才用草稿，
//   否则以状态里的出行信息为准（已提交过时）或从空表单开始。
import { z } from 'zod';
import { addDays, diffDays, isValidDate } from '../../../shared/time';
import {
  MAX_ELDERS,
  TRIP_DAYS_RANGE,
  TripRequestInputSchema,
  type TripRequestErrors,
} from '../../../shared/trip-request';
import type { TripRequest } from '../../../shared/types';
import type { PackageType } from './view';

/** 方言下拉框：粤语、普通话、其他（其他时另填） */
export type DialectChoice = '' | 'yue' | 'cmn' | 'other';
export type PickupChoice = 'car' | 'family' | 'none';

export const DIALECT_OPTIONS: readonly { value: Exclude<DialectChoice, ''>; label: string }[] = [
  { value: 'yue', label: '粤语' },
  { value: 'cmn', label: '普通话' },
  { value: 'other', label: '其他方言' },
];

export const PICKUP_OPTIONS: readonly { value: PickupChoice; label: string; hint: string }[] = [
  { value: 'car', label: '接站专车', hint: '司机在出站口举牌等候，送到酒店' },
  { value: 'family', label: '家人接站', hint: '到站时间和出站口会发给接站的家人' },
  { value: 'none', label: '不需要接站', hint: '' },
];

export interface ElderForm {
  /** 长辈编号（画像、追问记录用），新加的为 elder-1、elder-2 */
  id: string;
  title: string;
  name: string;
  age: string;
  phone: string;
  idNo: string;
  dialect: DialectChoice;
  /** 方言选“其他”时填写，如 潮汕话 */
  dialectOther: string;
  isPrimary: boolean;
}

export interface TripForm {
  packageType: PackageType;
  elders: ElderForm[];
  origin: string;
  destination: string;
  /** 让 AI 推荐目的地（只有孝心旅行可以） */
  aiRecommend: boolean;
  departDate: string;
  returnDate: string;
  days: string;
  homeToStationMin: string;
  budget: string;
  pickupType: PickupChoice;
  pickupName: string;
  pickupPhone: string;
  /** 下单人在长辈那里的称呼，如 女儿 */
  childTitle: string;
  /** 紧急联系人是下单的子女本人（默认） */
  emergencySelf: boolean;
  selfName: string;
  selfPhone: string;
  otherName: string;
  otherPhone: string;
  note: string;
}

export function emptyElder(id: string, isPrimary: boolean): ElderForm {
  return { id, title: '', name: '', age: '', phone: '', idNo: '', dialect: '', dialectOther: '', isPrimary };
}

/** 新表单：1 位长辈（主联系人）；孝心旅行默认接站专车，探亲出行为家人接站 */
export function emptyForm(packageType: PackageType): TripForm {
  return {
    packageType,
    elders: [emptyElder('elder-1', true)],
    origin: '',
    destination: '',
    aiRecommend: false,
    departDate: '',
    returnDate: '',
    days: '',
    homeToStationMin: '',
    budget: '',
    pickupType: packageType === 'visit' ? 'family' : 'car',
    pickupName: '',
    pickupPhone: '',
    childTitle: '',
    emergencySelf: true,
    selfName: '',
    selfPhone: '',
    otherName: '',
    otherPhone: '',
    note: '',
  };
}

function dialectChoiceOf(code: string | undefined): { dialect: DialectChoice; dialectOther: string } {
  if (code === undefined) return { dialect: '', dialectOther: '' };
  if (code === 'yue' || code === 'cmn') return { dialect: code, dialectOther: '' };
  if (code === '粤语') return { dialect: 'yue', dialectOther: '' };
  if (code === '普通话') return { dialect: 'cmn', dialectOther: '' };
  return { dialect: 'other', dialectOther: code };
}

const numText = (n: number | undefined): string => (n === undefined || !Number.isFinite(n) ? '' : String(n));

/**
 * 出行信息（TripRequest 或任意形状的输入，如“填入示例”接口返回的 request）→ 表单。
 * packageType 给出时以它为准（子女在套餐页选的），否则用输入里的，都没有时为孝心旅行。
 */
export function inputToForm(input: unknown, packageType?: PackageType): TripForm {
  const f = TripRequestInputSchema.parse(input ?? {});
  const type: PackageType = packageType ?? f.packageType ?? 'gift';
  const base = emptyForm(type);
  const rawElders = (f.elders ?? []).slice(0, MAX_ELDERS);
  const elders: ElderForm[] = rawElders.map((e, i) => ({
    id: e.id ?? `elder-${i + 1}`,
    title: e.title ?? '',
    name: e.name ?? '',
    age: numText(e.age),
    phone: e.phone ?? '',
    idNo: e.idNo ?? '',
    ...dialectChoiceOf(e.dialect),
    isPrimary: e.isPrimary === true,
  }));
  const form: TripForm = {
    ...base,
    elders: elders.length > 0 ? fixPrimary(uniqueIds(elders)) : base.elders,
    origin: f.origin ?? '',
    destination: f.destination ?? '',
    aiRecommend: f.aiRecommend === true && f.destination === undefined,
    departDate: f.departDate ?? '',
    returnDate: f.returnDate ?? '',
    days: numText(f.days),
    homeToStationMin: numText(f.homeToStationMin),
    budget: numText(f.budget),
    pickupType: f.pickup?.type ?? base.pickupType,
    pickupName: f.pickup?.name ?? '',
    pickupPhone: f.pickup?.phone ?? '',
    childTitle: f.childTitle ?? '',
    emergencySelf: true,
    selfName: f.emergencyContact?.name ?? '',
    selfPhone: f.emergencyContact?.phone ?? '',
    note: f.note ?? '',
  };
  // 只有返程日期或只有天数时补上另一个，界面上两个都显示
  return normalizeForm(syncDates(form, form.returnDate !== '' ? 'returnDate' : 'days'));
}

/** 已提交的出行信息 → 表单（修改出行信息时用） */
export function requestToForm(request: TripRequest, packageType?: PackageType): TripForm {
  return inputToForm(request, packageType);
}

/** 与 shared/trip-request 的长辈编号规则一致 */
const ELDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** 长辈编号为空、不合规则或重复时重新编号 */
function uniqueIds(elders: ElderForm[]): ElderForm[] {
  const seen = new Set<string>();
  return elders.map((e, i) => {
    let id = e.id.trim();
    if (!ELDER_ID_RE.test(id) || seen.has(id)) {
      let n = i + 1;
      while (seen.has(`elder-${n}`) || elders.some((o, j) => j !== i && o.id === `elder-${n}`)) n += 1;
      id = `elder-${n}`;
    }
    seen.add(id);
    return id === e.id ? e : { ...e, id };
  });
}

/** 主联系人恰好 1 位：没有时设第 1 位，多位时只保留第 1 个 */
function fixPrimary(elders: ElderForm[]): ElderForm[] {
  const idx = elders.findIndex((e) => e.isPrimary);
  const primary = idx < 0 ? 0 : idx;
  return elders.map((e, i) => (e.isPrimary === (i === primary) ? e : { ...e, isPrimary: i === primary }));
}

/** 套餐相关的约束：探亲出行不能让 AI 推荐目的地，接站固定为家人接站 */
export function normalizeForm(form: TripForm): TripForm {
  if (form.packageType !== 'visit') return form;
  if (!form.aiRecommend && form.pickupType === 'family') return form;
  return { ...form, aiRecommend: false, pickupType: 'family' };
}

const isDaysValue = (s: string) => /^\d+$/.test(s.trim()) && Number(s) >= TRIP_DAYS_RANGE.min && Number(s) <= TRIP_DAYS_RANGE.max;

/**
 * 返程日期和游玩天数联动（需求 2.2 二者填一个即可，界面上互相换算）：
 * - 改了去程日期：天数有效时按天数推出返程日期，否则按返程日期算天数；
 * - 改了返程日期：算出天数（返程早于去程时不动天数，由校验提示）；
 * - 改了天数：推出返程日期。
 */
export function syncDates(form: TripForm, changed: 'departDate' | 'returnDate' | 'days'): TripForm {
  const depart = form.departDate.trim();
  if (!isValidDate(depart)) return form;
  const ret = form.returnDate.trim();
  const daysFromReturn = () => {
    if (!isValidDate(ret)) return undefined;
    const n = diffDays(ret, depart) + 1;
    return n >= 1 ? String(n) : undefined;
  };
  if (changed === 'days' || (changed === 'departDate' && isDaysValue(form.days))) {
    if (!isDaysValue(form.days)) return form;
    return { ...form, returnDate: addDays(depart, Number(form.days) - 1) };
  }
  const days = daysFromReturn();
  return days !== undefined && days !== form.days ? { ...form, days } : form;
}

/** 改表单的一个或几个字段，并处理联动（日期、套餐约束） */
export function patchForm(form: TripForm, patch: Partial<TripForm>): TripForm {
  let next: TripForm = { ...form, ...patch };
  if ('departDate' in patch) next = syncDates(next, 'departDate');
  else if ('returnDate' in patch) next = syncDates(next, 'returnDate');
  else if ('days' in patch) next = syncDates(next, 'days');
  if (patch.aiRecommend === true) next = { ...next, destination: '' };
  return normalizeForm(next);
}

/** 改第 i 位长辈的字段；设为主联系人时取消另一位 */
export function patchElder(form: TripForm, index: number, patch: Partial<ElderForm>): TripForm {
  const elders = form.elders.map((e, i) => {
    if (i === index) return { ...e, ...patch };
    if (patch.isPrimary === true) return e.isPrimary ? { ...e, isPrimary: false } : e;
    return e;
  });
  return { ...form, elders };
}

/** 添加一位长辈（最多 2 位），编号不与已有的重复 */
export function addElder(form: TripForm): TripForm {
  if (form.elders.length >= MAX_ELDERS) return form;
  let n = form.elders.length + 1;
  while (form.elders.some((e) => e.id === `elder-${n}`)) n += 1;
  return { ...form, elders: [...form.elders, emptyElder(`elder-${n}`, form.elders.length === 0)] };
}

/** 去掉第 i 位长辈（至少保留 1 位）；去掉的是主联系人时，剩下的那位成为主联系人 */
export function removeElder(form: TripForm, index: number): TripForm {
  if (form.elders.length <= 1 || index < 0 || index >= form.elders.length) return form;
  return { ...form, elders: fixPrimary(form.elders.filter((_, i) => i !== index)) };
}

/** 表单 → validateTripRequest 的输入（空字符串由校验按未填处理） */
export function formToInput(form: TripForm): Record<string, unknown> {
  const visit = form.packageType === 'visit';
  const aiRecommend = !visit && form.aiRecommend;
  const pickupType: PickupChoice = visit ? 'family' : form.pickupType;
  return {
    childTitle: form.childTitle,
    packageType: form.packageType,
    elders: form.elders.map((e) => ({
      id: e.id,
      title: e.title,
      name: e.name,
      age: e.age,
      phone: e.phone,
      idNo: e.idNo,
      dialect: e.dialect === 'other' ? e.dialectOther : e.dialect,
      isPrimary: e.isPrimary,
    })),
    origin: form.origin,
    destination: aiRecommend ? '' : form.destination,
    aiRecommend,
    departDate: form.departDate,
    returnDate: form.returnDate,
    // 两个都有时以返程日期为准（界面上已互相换算），天数只在没有返程日期时提交
    days: form.returnDate.trim() === '' ? form.days : '',
    homeToStationMin: form.homeToStationMin,
    budget: form.budget,
    pickup: {
      type: pickupType,
      ...(pickupType === 'family' ? { name: form.pickupName, phone: form.pickupPhone } : {}),
    },
    emergencyContact: form.emergencySelf
      ? { name: form.selfName, phone: form.selfPhone }
      : { name: form.otherName, phone: form.otherPhone },
    note: form.note,
  };
}

// ---------------------------------------------------------------------------
// 错误提示
// ---------------------------------------------------------------------------

/** 表单控件的 id（错误提示的键与字段路径相同，如 elders.0.phone → tf-elders-0-phone） */
export function fieldId(path: string): string {
  return `tf-${path.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

/**
 * 把校验结果的字段路径换成表单上的位置：紧急联系人是本人时，错误显示在“您的姓名、手机号”旁；
 * 选“其他方言”时，方言的错误显示在另填的输入框旁。
 */
export function formErrors(errors: TripRequestErrors, form: TripForm): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [path, message] of Object.entries(errors)) {
    let key = path;
    let text = message;
    if (path === 'emergencyContact.name') {
      key = form.emergencySelf ? 'selfName' : 'otherName';
      if (form.emergencySelf) text = message.replace('紧急联系人', '您的');
    } else if (path === 'emergencyContact.phone') {
      key = form.emergencySelf ? 'selfPhone' : 'otherPhone';
      if (form.emergencySelf) text = message.replace('紧急联系人', '您的');
    } else {
      const m = /^elders\.(\d+)\.dialect$/.exec(path);
      if (m && form.elders[Number(m[1])]?.dialect === 'other') {
        key = `elders.${m[1]}.dialectOther`;
        text = '请填写会讲的方言，如 潮汕话';
      }
    }
    if (!(key in out)) out[key] = text;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 草稿（localStorage）
// ---------------------------------------------------------------------------

export const DRAFT_STORAGE_KEY = 'xiaoxing.child.tripDraft';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface TripDraft {
  form: TripForm;
  /** 编辑时状态里出行信息的指纹（requestKey）；还没提交过时没有 */
  basedOn?: string;
}

/** 出行信息的指纹：同样的出行信息得到同样的字符串 */
export function requestKey(request: TripRequest | undefined): string | undefined {
  if (!request) return undefined;
  const s = JSON.stringify(request);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return `${s.length.toString(36)}-${h.toString(36)}`;
}

const str = z.string().catch('');
const ElderFormSchema = z.object({
  id: z.string().min(1).catch('elder-1'),
  title: str,
  name: str,
  age: str,
  phone: str,
  idNo: str,
  dialect: z.enum(['', 'yue', 'cmn', 'other']).catch(''),
  dialectOther: str,
  isPrimary: z.boolean().catch(false),
});
const TripFormSchema = z.object({
  packageType: z.enum(['gift', 'visit']),
  elders: z.array(ElderFormSchema).min(1).max(MAX_ELDERS),
  origin: str,
  destination: str,
  aiRecommend: z.boolean().catch(false),
  departDate: str,
  returnDate: str,
  days: str,
  homeToStationMin: str,
  budget: str,
  pickupType: z.enum(['car', 'family', 'none']).catch('car'),
  pickupName: str,
  pickupPhone: str,
  childTitle: str,
  emergencySelf: z.boolean().catch(true),
  selfName: str,
  selfPhone: str,
  otherName: str,
  otherPhone: str,
  note: str,
});
const DraftSchema = z.object({ form: TripFormSchema, basedOn: z.string().optional().catch(undefined) });

/** 解析保存的草稿；内容不对时返回 undefined */
export function parseDraft(raw: string | null | undefined): TripDraft | undefined {
  if (!raw) return undefined;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const r = DraftSchema.safeParse(v);
  if (!r.success) return undefined;
  const form = normalizeForm({ ...r.data.form, elders: fixPrimary(uniqueIds(r.data.form.elders)) });
  return r.data.basedOn !== undefined ? { form, basedOn: r.data.basedOn } : { form };
}

export function loadDraft(storage: StorageLike | undefined): TripDraft | undefined {
  try {
    return parseDraft(storage?.getItem(DRAFT_STORAGE_KEY));
  } catch {
    return undefined;
  }
}

export function saveDraft(storage: StorageLike | undefined, draft: TripDraft): void {
  try {
    storage?.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch {
    // 存储已满或被禁用：草稿只是方便，不影响填写
  }
}

export function clearDraft(storage: StorageLike | undefined): void {
  try {
    storage?.removeItem(DRAFT_STORAGE_KEY);
  } catch {
    // 忽略
  }
}

/**
 * 打开填写页时的初始表单：
 * 1. 草稿是基于当前出行信息编辑的（basedOn 与当前一致，含都没有）→ 草稿；
 * 2. 状态里已有出行信息 → 以状态为准；
 * 3. 否则空表单。
 * packageType 给出时（套餐页刚选的）覆盖表单里的套餐。
 */
export function initialForm(
  draft: TripDraft | undefined,
  request: TripRequest | undefined,
  packageType: PackageType | undefined,
): TripForm {
  const key = requestKey(request);
  let form: TripForm;
  if (draft && draft.basedOn === key) form = draft.form;
  else if (request) form = requestToForm(request);
  else form = emptyForm(packageType ?? 'gift');
  return packageType !== undefined && form.packageType !== packageType ? normalizeForm({ ...form, packageType }) : form;
}
