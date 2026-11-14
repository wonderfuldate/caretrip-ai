// 求助卡 HelpCardService（design.md 组件 10；需求 16.1～16.7；任务 6.4）。
// - 常用求助按钮（需求 16.3）：按此刻所在的场景（selectNowCard：乘车日出发或到达、游玩日在景点或酒店）从
//   help-presets.json 挑 4 个，按钮文字转成长辈方言（粤语用固定的词语替换，不调用模型）。
// - 点按钮（presetId）：直接套用模板，用订单和行程卡数据填占位符（车次、开车时间、接站人、接站点、酒店、景点等），
//   不调用模型。没有数据的占位符：有通用说法的用通用说法（如“酒店”），没有的去掉所在的分句。
// - 长辈说出需求（录音或浏览器识别的文字）：语音识别（提示长辈的方言）→ helpCard 模型写成普通话求助卡
//   { cardMandarin, needMandarin, needDialect }（json_schema 结构化输出，zod 校验）；模型出错或没有结果时
//   用通用模板兜底，把长辈的原话写进卡片。识别为空或太短、识别出错时用方言请长辈再讲一次，并给 4 个常用求助按钮。
// - 求助卡都保证有礼貌开场“您好”、长辈只会讲哪种方言的说明、需求和“谢谢”（需求 16.2，Property 14）。
// - 工作人员回答（需求 16.5、16.6）：按住说普通话（识别提示 cmn）或在文字框输入 → helpCard 模型翻译成长辈方言
//   { dialect, mandarin } → 合成方言语音；识别不了时请工作人员再说一遍，并提供文字输入框。
//   长辈不讲粤语时不翻译（方言改写目前只支持粤语）；模型出错时用普通话原文朗读。
// - 每次生成求助卡都写入看护面板：时间线“{称呼}正在向工作人员求助：{需求}”和一条 kind 为 help 的通知（需求 16.7）；
//   工作人员的回答写入时间线“工作人员回答：{普通话}”。当前求助卡和回答保存在 state.help，长辈端和子女端从快照读取。
// - 合成失败只返回文字（design.md Error Handling）。
import { z } from 'zod';
import { demoNow } from '../../shared/clock';
import { selectNowCard } from '../../shared/now-card';
import { dateText, sentences, tidyText, withPeriod, zh } from '../../shared/text';
import { addMinutes, compareIso, dateOf, isValidIso, timeOf, toMinutes } from '../../shared/time';
import { dialectName } from '../../shared/trip-request';
import type {
  DemoState,
  HelpCard,
  HelpCardResponse,
  HelpCardResult,
  HelpCardRetry,
  HelpPresetButton,
  HelpPresetsResponse,
  HelpReply,
  HelpReplyAnswer,
  HelpReplyResponse,
  HelpReplyRetry,
  HelpSceneName,
  LegGuide,
  Slot,
  TripCard,
} from '../../shared/types';
import type { JsonSchemaFormat, ModelGateway } from '../ai';
import type { Dataset, HelpPreset, TemplatePlaceholder } from '../dataset';
import { appendTimeline } from '../demo/timeline';
import type { Dialect, SpeechService } from '../speech';
import type { StateStore } from '../state/store';
import { isCantonese, speechDialectOf } from '../tripcard/dialect';
import { appendNotification, childTitleOf, elderDialectOf, eldersTitleOf } from './progress';
import { meaningfulLength, MIN_QUESTION_CHARS } from './qa';

/** 求助卡用到的数据集查询 */
export type HelpDataset = Pick<Dataset, 'getHelpPreset' | 'listHelpPresets'>;

export interface HelpDeps {
  store: StateStore;
  dataset: HelpDataset;
  /** 只用到 responses（测试时可以换成假网关） */
  gateway: Pick<ModelGateway, 'responses'>;
  speech: Pick<SpeechService, 'transcribe' | 'synthesize'>;
  logger?: Pick<Console, 'warn'>;
  /** 真实时间（毫秒），默认 Date.now；演示时间由状态中的演示时钟换算 */
  realNow?: () => number;
}

/** 生成求助卡：常用求助编号、浏览器已识别的文字，或录音（16kHz 单声道 WAV） */
export type HelpCardInput =
  | { kind: 'preset'; presetId: string }
  | { kind: 'text'; text: string }
  | { kind: 'audio'; audio: Uint8Array };

/** 工作人员回答：文字（typed 为 true 表示在文字框里输入，false 表示浏览器识别的语音），或录音 */
export type HelpReplyInput = { kind: 'text'; text: string; typed: boolean } | { kind: 'audio'; audio: Uint8Array };

/** 不能处理的请求（没有行程卡、没有求助卡、求助编号不存在），status 为 HTTP 状态码 */
export class HelpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HelpError';
    this.status = status;
  }
}

/** 求助通知的 kind */
export const HELP_NOTIFICATION_KIND = 'help';
/** 常用求助按钮个数（需求 16.3） */
export const HELP_BUTTON_COUNT = 4;
/** 请工作人员再说一遍（需求 16.6） */
export const STAFF_RETRY_MANDARIN = '没听清，请您再说一遍，也可以在下面输入文字';

export const HELP_OPENING = '您好';
export const HELP_THANKS = '谢谢';
/** 长辈只会讲哪种方言的说明，如 我们只会讲粤语 */
export const dialectStatementOf = (name: string): string => `我们只会讲${name}`;

// ---------------------------------------------------------------------------
// 方言短句
// ---------------------------------------------------------------------------

interface Phrases {
  /** 请长辈再讲一次 */
  retry: string;
  /** 求助卡写好了，请长辈把手机给工作人员看 */
  showCard: string;
}

const YUE_PHRASES: Phrases = {
  retry: '我冇听清楚，唔该再讲一次。或者点下面嘅按钮。',
  showCard: '求助卡写好咗，将手机俾工作人员睇。',
};

const CMN_PHRASES: Phrases = {
  retry: '我没听清楚，请再说一次。也可以点下面的按钮。',
  showCard: '求助卡写好了，把手机给工作人员看。',
};

const phrasesOf = (dialect: string): Phrases => (isCantonese(dialect) ? YUE_PHRASES : CMN_PHRASES);

/** 给工作人员的提示（求助卡上“按住说普通话”按钮旁边，需求 16.4） */
export function dialectNoteOf(dialect: string): string {
  const name = dialectName(dialect);
  return isCantonese(dialect)
    ? `老人只会讲${name}。请按住下面的按钮说普通话，手机会翻译成${name}读给他们听。`
    : '请按住下面的按钮说普通话，手机会读给老人听。';
}

/** 粤语按钮文字：按词替换（不调用模型） */
const YUE_LABEL_WORDS: readonly (readonly [string, string])[] = [
  ['卫生间', '洗手间'],
  ['我们', '我哋'],
  ['迷路了', '荡失路'],
  ['打不开', '打唔开'],
  ['取行李', '攞行李'],
  ['休息', '唞下'],
  ['打车', '搭的士'],
  ['找', '揾'],
  ['的', '嘅'],
];

/** 按钮上给长辈看的文字：粤语如 找检票口 → 揾检票口，其他方言用普通话原文 */
export function helpLabelOf(label: string, dialect: string): string {
  if (!isCantonese(dialect)) return label;
  return YUE_LABEL_WORDS.reduce((s, [from, to]) => s.split(from).join(to), label);
}

// ---------------------------------------------------------------------------
// 求助卡文字：模板填充和要素检查
// ---------------------------------------------------------------------------

export type HelpVars = Partial<Record<TemplatePlaceholder, string>>;

/** 没有数据时的通用说法；不在这里的占位符没有数据时去掉所在的分句 */
export const HELP_VAR_DEFAULTS: Readonly<HelpVars> = {
  elderTitles: '我们',
  childTitle: '家里人',
  dialectName: '方言',
  destination: '这里',
  stationName: '车站',
  pickupName: '人',
  pickupPoint: '出口外面',
  hotelName: '酒店',
  attractionName: '景区',
};

const PLACEHOLDER_RE = /\{([^{}]*)\}/g;
const filled = (v: string | undefined): v is string => v !== undefined && v.trim() !== '';

/** 拆出句末的标点 */
function splitEnd(sentence: string): { body: string; end: string } {
  const end = /[。！？]$/.test(sentence) ? sentence.slice(-1) : '';
  return { body: end ? sentence.slice(0, -1) : sentence, end };
}

/**
 * 填充求助模板：有值的占位符直接替换，没有值的用通用说法（HELP_VAR_DEFAULTS）；
 * 仍没有值的占位符去掉所在的分句（如没有车次时去掉“我们坐 {trainNo} 次列车”），整句都去掉时去掉这一句。
 */
export function fillHelpTemplate(template: string, vars: HelpVars): string {
  const v: HelpVars = { ...HELP_VAR_DEFAULTS };
  for (const [k, val] of Object.entries(vars) as [TemplatePlaceholder, string | undefined][]) {
    if (filled(val)) v[k] = val.trim();
  }
  const known = (clause: string) => [...clause.matchAll(PLACEHOLDER_RE)].every((m) => filled(v[m[1] as TemplatePlaceholder]));
  const out: string[] = [];
  for (const s of sentences(template)) {
    const { body, end } = splitEnd(s);
    const kept = body.split('，').filter((c) => c.trim() !== '' && known(c));
    if (kept.length === 0) continue;
    out.push(`${kept.map((c) => c.replace(PLACEHOLDER_RE, (_, k: string) => v[k as TemplatePlaceholder]!)).join('，')}${end}`);
  }
  return tidyText(out.join(''));
}

/** 需求以外的分句：开场、方言说明、听不懂普通话、谢谢 */
const NON_NEED_CLAUSES: readonly RegExp[] = [/^您好$/, /只会讲/, /^听不太懂普通话$/, /^谢谢(您|你)?了?$/];

/** 求助卡的需求部分：去掉开场“您好”、方言说明、“听不太懂普通话”和“谢谢”后剩下的句子 */
export function helpNeedOf(text: string): string {
  const out: string[] = [];
  for (const s of sentences(tidyText(text))) {
    const { body, end } = splitEnd(s);
    const kept = body
      .split(/[，,]/)
      .map((c) => c.trim())
      .filter((c) => c !== '' && !NON_NEED_CLAUSES.some((re) => re.test(c)));
    if (kept.length > 0) out.push(`${kept.join('，')}${end || '。'}`);
  }
  return out.join('');
}

/** 没有需求时补上的话 */
export const DEFAULT_HELP_NEED = '请您帮帮我们。';

/**
 * 保证求助卡有四个要素（需求 16.2）：开头是“您好”，有“我们只会讲{方言}”，有需求（没有时补上“请您帮帮我们。”），
 * 有“谢谢”。长辈讲普通话时去掉“听不太懂普通话”。
 */
export function ensureHelpCardElements(text: string, name: string): string {
  let t = tidyText(text);
  if (name === '普通话') t = t.replace(/[，,]?听不太懂普通话/g, '');
  if (!t.startsWith(HELP_OPENING)) t = `${HELP_OPENING}，${t}`;
  const statement = dialectStatementOf(name);
  // 用函数给出替换文字：方言名是表单里填的原文，其中的 $& $$ 等不能当成替换模式
  if (!t.includes(statement)) t = t.replace(/^您好[，,！!。]?/, () => `${HELP_OPENING}，${statement}。`);
  if (helpNeedOf(t) === '') {
    const thanks = /谢谢[^。！？]*[。！？]?$/.exec(t);
    t = thanks
      ? `${withPeriod(t.slice(0, thanks.index).replace(/[，,]+$/, ''))}${DEFAULT_HELP_NEED}${thanks[0]}`
      : `${withPeriod(t)}${DEFAULT_HELP_NEED}`;
  }
  if (!t.includes(HELP_THANKS)) t = `${withPeriod(t.replace(/[，,]+$/, ''))}${HELP_THANKS}！`;
  return t;
}

/** 求助卡是否有四个要素：礼貌开场、方言说明、需求、谢谢（Property 14 的判定） */
export function helpCardHasElements(text: string, name: string): boolean {
  return (
    text.startsWith(HELP_OPENING) && text.includes(dialectStatementOf(name)) && helpNeedOf(text) !== '' && text.includes(HELP_THANKS)
  );
}

/** 按常用求助模板生成求助卡全文（不调用模型） */
export function presetHelpText(preset: Pick<HelpPreset, 'template'>, vars: HelpVars): string {
  const name = filled(vars.dialectName) ? vars.dialectName.trim() : HELP_VAR_DEFAULTS.dialectName!;
  return ensureHelpCardElements(fillHelpTemplate(preset.template, { ...vars, dialectName: name }), name);
}

/** 用需求拼一张求助卡：您好，我们只会讲粤语，听不太懂普通话。{需求}谢谢！ */
export function composeHelpCardText(name: string, need: string): string {
  return ensureHelpCardElements(`${HELP_OPENING}，${dialectStatementOf(name)}，听不太懂普通话。${withPeriod(need.trim())}${HELP_THANKS}！`, name);
}

/** 模型没有结果时的通用求助卡：把长辈的原话写进去 */
export function fallbackHelpCardText(name: string, heard: string): string {
  const words = heard.trim().replace(/[\s。！？!?.，,、；;：:]+$/u, '');
  return composeHelpCardText(name, words ? `我们想问：${words}。请您帮帮我们。` : DEFAULT_HELP_NEED);
}

// ---------------------------------------------------------------------------
// 场景与常用求助按钮
// ---------------------------------------------------------------------------

type HelpStateView = Pick<DemoState, 'request' | 'plan' | 'tripCard'>;

export interface HelpSceneInfo {
  scene: HelpSceneName;
  /** 乘车日的阶段：出发（出门到上车）或到达（快到站、出站和出站后） */
  phase?: 'depart' | 'arrive';
  /** 所在的大交通（tripCard.legs 的下标） */
  legIndex?: number;
  /** 游玩日正在游玩或接下来要去的景点 */
  attraction?: Slot;
}

/** 只在出发时显示的求助（到站后用不上） */
export const DEPART_ONLY_PRESETS: ReadonlySet<string> = new Set(['rail-gate', 'airport-gate']);
/** 只在到达时显示的求助（出发时用不上） */
export const ARRIVE_ONLY_PRESETS: ReadonlySet<string> = new Set(['rail-exit', 'rail-pickup', 'airport-baggage', 'airport-pickup']);

const sceneOfMode = (leg: Pick<LegGuide, 'mode'>): HelpSceneName => (leg.mode === 'train' ? 'rail' : 'airport');

/** 游玩日：出门后到回酒店前在景点（吃饭也算在外面），其余时间在酒店 */
function tourSceneOf(slots: readonly Slot[], nowMin: number): HelpSceneInfo {
  const sorted = [...slots].sort((a, b) => toMinutes(a.start) - toMinutes(b.start));
  let last: Slot | undefined;
  let out = false;
  for (const s of sorted) {
    if (toMinutes(s.start) > nowMin) break;
    if (s.kind === 'attraction') {
      last = s;
      out = true;
    } else if (s.kind === 'rest' || s.kind === 'hotel') {
      out = false;
    }
  }
  if (out && last) return { scene: 'attraction', attraction: last };
  const next = sorted.find((s) => s.kind === 'attraction' && toMinutes(s.start) > nowMin) ?? last;
  return { scene: 'hotel', ...(next ? { attraction: next } : {}) };
}

/** 最早出发的那段大交通的下标 */
function firstLegIndex(card: Pick<TripCard, 'legs'>): number {
  let best = -1;
  card.legs.forEach((l, i) => {
    if (best < 0 || compareIso(l.departAt, card.legs[best]!.departAt) < 0) best = i;
  });
  return best;
}

/**
 * 此刻所在的求助场景（按现在卡片判断）：
 * - 乘车日：高铁站或机场；陪行到“快到站”及以后、或本段走完还没和接站人会合时为到达，之前为出发；
 *   已会合或已入住时为酒店；
 * - 行程开始前：第一段大交通的出发；
 * - 游玩日：出门后到回酒店前在景点，其余时间在酒店；没有安排的一天在酒店；
 * - 方案没有酒店时，酒店场景改为通用；其他情况为通用。
 */
export function helpSceneOf(state: HelpStateView, now: string): HelpSceneInfo {
  const card = state.tripCard;
  if (!card) return { scene: 'any' };
  const hotelOr = (info: Omit<HelpSceneInfo, 'scene'> = {}): HelpSceneInfo => ({ scene: state.plan?.hotel ? 'hotel' : 'any', ...info });
  const nc = selectNowCard(state, now);
  if ((nc.kind === 'travel' || nc.kind === 'afterTravel') && nc.legIndex !== undefined) {
    const leg = card.legs[nc.legIndex]!;
    if (nc.kind === 'afterTravel' && (leg.metAt || leg.checkinAt)) return hotelOr({ legIndex: nc.legIndex });
    const step = nc.stepIndex ?? leg.current;
    const phase = nc.kind === 'afterTravel' || step >= leg.steps.length - 2 ? 'arrive' : 'depart';
    return { scene: sceneOfMode(leg), phase, legIndex: nc.legIndex };
  }
  if (nc.kind === 'countdown') {
    const i = firstLegIndex(card);
    return i >= 0 ? { scene: sceneOfMode(card.legs[i]!), phase: 'depart', legIndex: i } : { scene: 'any' };
  }
  if (nc.kind === 'tour') {
    const day = card.days.find((d) => d.date === dateOf(now));
    if (day) {
      const t = tourSceneOf(day.slots, toMinutes(timeOf(now)));
      return t.scene === 'hotel' ? hotelOr(t.attraction ? { attraction: t.attraction } : {}) : t;
    }
  }
  if (nc.kind === 'tour' || nc.kind === 'free') return hotelOr();
  return { scene: 'any' };
}

/** 这段大交通（没有时看整个方案）有没有接站人：接站只在去程的目的地 */
function hasPickupFor(state: HelpStateView, leg: LegGuide | undefined): boolean {
  return state.plan?.pickup !== undefined && (!leg || leg.direction === 'outbound');
}

/**
 * 当前场景的 4 个常用求助（需求 16.3）：先取该场景的（乘车日按出发或到达筛选），再取通用的，
 * 都按 help-presets.json 的 order 排序；没有接站人时不显示找接站的人；不够 4 个时用其他场景的补足。
 */
export function pickHelpPresets(state: HelpStateView, dataset: Pick<Dataset, 'listHelpPresets'>, info: HelpSceneInfo): HelpPreset[] {
  const leg = info.legIndex !== undefined ? state.tripCard?.legs[info.legIndex] : undefined;
  const pickup = hasPickupFor(state, leg);
  const usable = (p: HelpPreset) => pickup || !p.template.includes('{pickupName}');
  const inPhase = (p: HelpPreset) =>
    info.phase === 'depart' ? !ARRIVE_ONLY_PRESETS.has(p.id) : info.phase === 'arrive' ? !DEPART_ONLY_PRESETS.has(p.id) : true;
  const out: HelpPreset[] = [];
  const add = (p: HelpPreset) => {
    if (out.length < HELP_BUTTON_COUNT && usable(p) && !out.some((x) => x.id === p.id)) out.push(p);
  };
  dataset.listHelpPresets(info.scene).filter(inPhase).forEach(add);
  dataset.listHelpPresets().forEach(add);
  return out;
}

/** 常用求助按钮：长辈方言的文字和普通话原文 */
export function helpButtonsOf(presets: readonly Pick<HelpPreset, 'id' | 'label'>[], dialect: string): HelpPresetButton[] {
  return presets.map((p) => ({ id: p.id, label: helpLabelOf(p.label, dialect), labelMandarin: p.label }));
}

// ---------------------------------------------------------------------------
// 模板占位符的值
// ---------------------------------------------------------------------------

/** 求助卡上用的地点：去掉全角括号里的补充说明 */
function shortPlace(text: string): string {
  const s = text.replace(/（[^）]*）/g, '').trim();
  return s || text.trim();
}

/** 模板用哪段大交通：所在的那段；预设属于另一种交通方式时，取该方式还没走完的第一段（都走完了取最后一段） */
function helpLegOf(card: TripCard, info: HelpSceneInfo, preset?: Pick<HelpPreset, 'scene'>): LegGuide | undefined {
  const active = info.legIndex !== undefined ? card.legs[info.legIndex] : undefined;
  const mode = preset?.scene === 'rail' ? 'train' : preset?.scene === 'airport' ? 'flight' : undefined;
  if (!mode || active?.mode === mode) return active;
  const same = card.legs.filter((l) => l.mode === mode).sort((a, b) => compareIso(a.departAt, b.departAt));
  return same.find((l) => !l.endedAt && l.current < l.steps.length) ?? same.at(-1);
}

/** 没有所在景点时：今天及以后最早的景点，没有时取最后一个 */
function upcomingAttraction(card: TripCard, now: string): Slot | undefined {
  const today = dateOf(now);
  const all = [...card.days]
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .flatMap((d) => d.slots.filter((s) => s.kind === 'attraction').map((s) => ({ date: d.date, s })));
  return (all.find((x) => x.date >= today) ?? all.at(-1))?.s;
}

/** 填求助模板的占位符：长辈称呼和方言、所在的大交通（车次、时间、座位、站名）、接站、酒店和景点 */
export function helpVarsOf(state: HelpStateView, now: string, info: HelpSceneInfo, preset?: Pick<HelpPreset, 'id' | 'scene'>): HelpVars {
  const card = state.tripCard;
  const plan = state.plan;
  const vars: HelpVars = {
    elderTitles: eldersTitleOf(state),
    childTitle: childTitleOf(state),
    dialectName: dialectName(elderDialectOf(state)),
  };
  if (plan?.destination) vars.destination = plan.destination;
  if (plan?.hotel) vars.hotelName = plan.hotel.name;

  const leg = card ? helpLegOf(card, info, preset) : undefined;
  if (leg) {
    const legPlan = plan?.legs.find((l) => l.id === leg.legId);
    const arriving = preset
      ? ARRIVE_ONLY_PRESETS.has(preset.id) || (info.phase === 'arrive' && !DEPART_ONLY_PRESETS.has(preset.id))
      : info.phase === 'arrive';
    if (leg.mode === 'train') vars.trainNo = leg.productId;
    else vars.flightNo = leg.productId;
    vars.departTime = timeOf(leg.departAt);
    vars.arriveTime = timeOf(addMinutes(leg.arriveAt, leg.delayMin));
    vars.leaveTime = timeOf(leg.leaveAt);
    vars.stationName = arriving ? leg.toName : leg.fromName;
    const terminal = arriving ? legPlan?.toTerminal : legPlan?.fromTerminal;
    if (terminal) vars.terminal = terminal;
    if (legPlan) vars.seatClass = legPlan.seatClassName;
    const seat = /^(\S+)\s*车\s+(.+)$/.exec(leg.seatText);
    if (seat) {
      vars.coach = seat[1]!;
      vars.seat = seat[2]!;
    } else if (leg.seatText) {
      vars.seat = leg.seatText;
    }
    const stationId = arriving ? legPlan?.toId : legPlan?.fromId;
    const service = plan?.services.find((s) => s.stationId === stationId);
    if (service) {
      vars.serviceName = service.name;
      vars.serviceMeetPoint = shortPlace(service.meetPoint);
    }
  }

  const pickup = plan?.pickup;
  if (pickup && hasPickupFor(state, leg)) {
    vars.pickupName = pickup.name;
    vars.pickupPoint = shortPlace(pickup.meetPoint);
    if (isValidIso(pickup.meetAt)) vars.pickupTime = timeOf(pickup.meetAt);
    if (pickup.car) vars.carPlate = pickup.car.plate;
  }

  const a = info.attraction ?? (card ? upcomingAttraction(card, now) : undefined);
  if (a) vars.attractionName = a.attractionName ?? a.text;
  return vars;
}

// ---------------------------------------------------------------------------
// 提示词与模型输出
// ---------------------------------------------------------------------------

/** 交给 helpCard 模型的【当前情况】：时间、长辈和方言、所在场景、大交通、接站、酒店和景点 */
export function buildHelpContext(state: HelpStateView, now: string, info: HelpSceneInfo): string {
  const v = helpVarsOf(state, now, info);
  const card = state.tripCard;
  const leg = info.legIndex !== undefined ? card?.legs[info.legIndex] : undefined;
  const elders = state.request?.elders ?? [];
  const lines: string[] = [];
  lines.push(`- 现在（演示时间）：${dateText(dateOf(now))} ${timeOf(now)}`);
  lines.push(
    `- 出行的长辈：${eldersTitleOf(state)}${elders.length > 1 ? `（${elders.map((e) => e.title).join('、')}）` : ''}，讲${v.dialectName}，听不太懂普通话`,
  );
  const no = leg ? zh`${leg.productId}${leg.mode === 'train' ? '次列车' : '航班'}` : '';
  const step = leg && leg.current < leg.steps.length ? `（陪行进行到第 ${leg.current + 1} 步“${leg.steps[leg.current]!.title}”）` : '';
  const where: Record<HelpSceneName, string> = {
    rail: '',
    airport: '',
    attraction: `在${v.attractionName ?? '景区'}游玩`,
    hotel: `在酒店（${v.hotelName ?? '酒店'}）附近`,
    any: '不确定',
  };
  const scene =
    (info.scene === 'rail' || info.scene === 'airport') && leg
      ? info.phase === 'arrive'
        ? zh`坐${no}刚到${leg.toName}${step}`
        : zh`在${leg.fromName}，准备坐${no}${step}`
      : where[info.scene];
  lines.push(`- 所在场景：${scene || '不确定'}`);
  if (leg) {
    const verb = leg.mode === 'train' ? '开车' : '起飞';
    lines.push(
      zh`- 这段${leg.mode === 'train' ? '高铁' : '飞机'}：${leg.productId}，${leg.fromName}→${leg.toName}，${timeOf(leg.departAt)}${verb}，` +
        zh`${v.arriveTime}到${leg.delayMin > 0 ? `（晚点 ${leg.delayMin} 分钟）` : ''}，座位${leg.seatText}`,
    );
  }
  const pk = state.plan?.pickup;
  if (pk && hasPickupFor(state, leg)) {
    lines.push(
      `- 接站：${pk.type === 'car' ? '接站专车' : '家人接站'}，${pk.name}${pk.phone ? `（电话 ${pk.phone}）` : ''}在${pk.meetPoint}等` +
        (pk.car ? `；${pk.car.vehicle}，车牌 ${pk.car.plate}` : ''),
    );
  }
  const h = state.plan?.hotel;
  if (h) lines.push(`- 酒店：${h.name}（${h.address}）`);
  if (v.attractionName && (info.scene === 'attraction' || info.scene === 'hotel')) {
    lines.push(`- ${info.scene === 'attraction' ? '正在游玩' : '要去'}的景点：${v.attractionName}`);
  }
  return lines.join('\n');
}

/** helpCard 生成求助卡的规则 */
export function helpCardRules(dialect: string): string {
  const yue = isCantonese(dialect);
  const name = dialectName(dialect);
  const speak = yue ? '广州话（粤语）' : name;
  const notMandarin = name === '普通话' ? '' : '，听不太懂普通话';
  const restate = yue
    ? 'needDialect：用广州话口语向长辈复述你理解的需求，以“你想”开头，一句话；全部用简体字（嘅、啲、咗、喺、冇、揾、俾），不要用繁体字。'
    : 'needDialect：用简单的普通话向长辈复述你理解的需求，以“您想”开头，一句话。';
  const example = yue
    ? {
        said: '专车喺边度上车啊？',
        out: {
          cardMandarin: '您好，我们只会讲粤语，听不太懂普通话。请问接站专车在哪里上车？司机姓张。谢谢！',
          needMandarin: '请问接站专车在哪里上车？司机姓张。',
          needDialect: '你想问接站专车喺边度上车。',
        },
      }
    : {
        said: '专车在哪里上车？',
        out: {
          cardMandarin: `您好，我们只会讲${name}${notMandarin}。请问接站专车在哪里上车？司机姓张。谢谢！`,
          needMandarin: '请问接站专车在哪里上车？司机姓张。',
          needDialect: '您想问接站专车在哪里上车。',
        },
      };
  return [
    `你是“孝行”App 的求助卡助手。出门在外的长辈只会讲${speak}${notMandarin}，也不会打字，要向车站、机场、景区或酒店的工作人员求助。` +
      `用户消息是长辈说的话（语音识别结果，可能有同音错字），请按意思理解，写成一张给工作人员看的普通话求助卡。求助卡会用大字显示在长辈的手机上，由长辈拿给工作人员看。`,
    '规则：',
    `1. cardMandarin：完整的求助卡，用礼貌、简短的普通话，格式为“您好，我们只会讲${name}${notMandarin}。{需求}谢谢！”。需求写清楚要去哪里、找什么或要问什么，一般 1～2 句，不超过 60 个字。`,
    '2. 需要时用下面【当前情况】里的车次或航班、站名、接站人、酒店和景点把需求补充完整（例如找接站的人时写上接站人的称呼），资料里没有的信息不要编。',
    '3. needMandarin：只写需求那部分，不含“您好”、方言说明和“谢谢”，给子女看长辈在问什么。',
    `4. ${restate}`,
    '5. 时间、车次、航班号、车厢座位、站名、人名、电话和车牌照抄，阿拉伯数字不要改成中文。',
    '6. 只输出 JSON：{"cardMandarin": "…", "needMandarin": "…", "needDialect": "…"}。',
    '示例（【当前情况】里接站人是张师傅）：',
    `长辈说：${example.said}`,
    `输出：${JSON.stringify(example.out)}`,
  ].join('\n');
}

/** helpCard 生成求助卡的 developer 消息：规则加当前情况 */
export function buildHelpCardDeveloper(state: HelpStateView, now: string, info: HelpSceneInfo): string {
  return `${helpCardRules(elderDialectOf(state))}\n\n【当前情况】\n${buildHelpContext(state, now, info)}`;
}

/** helpCard 生成求助卡的 user 消息 */
export function helpCardInput(heard: string): string {
  return `长辈说的话（语音识别结果，可能有同音错字）：${heard}`;
}

/** helpCard 翻译工作人员回答的规则（只用于粤语） */
export function helpReplyRules(cardText: string): string {
  return [
    '你是“孝行”App 的翻译。长辈只会讲广州话（粤语），听不太懂普通话，正拿着手机上的求助卡向工作人员求助。',
    `求助卡上写的是：${cardText}`,
    '用户消息是工作人员用普通话的回答（语音识别结果或工作人员手打的文字，可能有同音错字），请按意思理解，翻译给长辈听。翻译会用粤语语音读给长辈听，也会用大字显示在手机上。',
    '规则：',
    '1. dialect：翻译成地道的广州话口语，像家里后生同长辈讲嘢；全部用简体字书写，粤语字也用简体（嘅、啲、咗、喺、嚟、冇、佢哋、系、揾、俾），不要用繁体字。句子要短，一句只讲一件事，按工作人员讲的先后顺序。',
    '2. 不增加、不删减信息，不加称呼、客套话或解释。地名、出口和通道名、楼层、方向、号码、车次、航班号、人名和时间照抄，阿拉伯数字不要改成中文。',
    '3. mandarin：工作人员的原话，只补上标点、改正明显的同音错字，不改意思。',
    '4. 只输出 JSON：{"dialect": "…", "mandarin": "…"}。',
    '示例：',
    '工作人员说：从北出站口出去右转坐电梯下到B2层就是网约车上车区',
    '输出：{"dialect":"由北出站口出去，转右，坐电梯落到 B2 层，就系网约车上车嘅地方。","mandarin":"从北出站口出去右转，坐电梯下到 B2 层就是网约车上车区。"}',
  ].join('\n');
}

/** helpCard 翻译回答的 developer 消息：规则加当前情况 */
export function buildHelpReplyDeveloper(state: HelpStateView, now: string, info: HelpSceneInfo, card: Pick<HelpCard, 'text'>): string {
  return `${helpReplyRules(card.text)}\n\n【当前情况】\n${buildHelpContext(state, now, info)}`;
}

/** helpCard 翻译回答的 user 消息 */
export function helpReplyInput(heard: string, typed: boolean): string {
  return `工作人员的回答（${typed ? '工作人员手打的文字' : '语音识别结果，可能有同音错字'}）：${heard}`;
}

export const HELP_CARD_TEXT_FORMAT: JsonSchemaFormat = {
  type: 'json_schema',
  name: 'help_card',
  schema: {
    type: 'object',
    properties: {
      cardMandarin: { type: 'string', description: '完整的普通话求助卡：您好、只会讲哪种方言、需求、谢谢' },
      needMandarin: { type: 'string', description: '只有需求部分的普通话，给子女看' },
      needDialect: { type: 'string', description: '用长辈方言复述的需求，读给长辈听' },
    },
    required: ['cardMandarin', 'needMandarin', 'needDialect'],
    additionalProperties: false,
  },
};

export const HELP_REPLY_TEXT_FORMAT: JsonSchemaFormat = {
  type: 'json_schema',
  name: 'help_reply',
  schema: {
    type: 'object',
    properties: {
      dialect: { type: 'string', description: '翻译成长辈方言口语的回答，用于播报和大字显示' },
      mandarin: { type: 'string', description: '工作人员的普通话原话（只补标点、改正明显的同音错字）' },
    },
    required: ['dialect', 'mandarin'],
    additionalProperties: false,
  },
};

/** 取出输出中的 JSON 对象（容忍 ```json 代码块和前后多余的文字）；没有或不合法时返回 undefined */
function extractJson(outputText: string): unknown {
  const t = outputText.trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(t.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

const HelpCardOutputSchema = z.object({
  cardMandarin: z.string().default(''),
  needMandarin: z.string().default(''),
  needDialect: z.string().default(''),
});
export type HelpCardOutput = z.infer<typeof HelpCardOutputSchema>;

/** 解析求助卡 JSON；不合法或卡片和需求都为空时返回 undefined */
export function parseHelpCardJson(outputText: string): HelpCardOutput | undefined {
  const parsed = HelpCardOutputSchema.safeParse(extractJson(outputText));
  if (!parsed.success) return undefined;
  const out = {
    cardMandarin: parsed.data.cardMandarin.trim(),
    needMandarin: parsed.data.needMandarin.trim(),
    needDialect: parsed.data.needDialect.trim(),
  };
  return out.cardMandarin === '' && out.needMandarin === '' ? undefined : out;
}

/**
 * 整理模型的求助卡（简单兜底）：JSON 合法时用它（cardMandarin 为空时用需求拼一张），保证四个要素；
 * 不是 JSON 的纯文字当作求助卡全文；空输出或坏掉的 JSON 返回 undefined（由调用方用通用模板）。
 */
export function interpretHelpCardOutput(
  outputText: string,
  name: string,
): { text: string; need: string; needDialect: string; parsed: boolean } | undefined {
  const json = parseHelpCardJson(outputText);
  if (json) {
    const text = ensureHelpCardElements(json.cardMandarin || composeHelpCardText(name, json.needMandarin), name);
    return { text, need: helpNeedOf(json.needMandarin) || helpNeedOf(text), needDialect: json.needDialect, parsed: true };
  }
  const t = outputText.trim();
  if (t === '' || t.includes('{')) return undefined;
  const text = ensureHelpCardElements(t, name);
  return { text, need: helpNeedOf(text), needDialect: '', parsed: false };
}

const HelpReplyOutputSchema = z.object({ dialect: z.string(), mandarin: z.string().default('') });

/**
 * 整理模型的翻译：JSON 合法时用它（mandarin 为空时用原话）；不是 JSON 的纯文字当作方言翻译；
 * 空输出或坏掉的 JSON 返回 undefined（由调用方用普通话原文朗读）。
 */
export function interpretHelpReplyOutput(outputText: string, heard: string): { dialect: string; mandarin: string } | undefined {
  const parsed = HelpReplyOutputSchema.safeParse(extractJson(outputText));
  if (parsed.success) {
    const dialect = parsed.data.dialect.trim();
    if (dialect === '') return undefined;
    return { dialect, mandarin: parsed.data.mandarin.trim() || heard };
  }
  const t = outputText.trim();
  if (t === '' || t.includes('{')) return undefined;
  return { dialect: t, mandarin: heard };
}

// ---------------------------------------------------------------------------
// 接口实现
// ---------------------------------------------------------------------------

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const nowOf = (deps: Pick<HelpDeps, 'realNow'>, state: Pick<DemoState, 'clock'>): string =>
  demoNow(state.clock, (deps.realNow ?? Date.now)());

/** 合成一句话；合成失败或由浏览器朗读时返回 undefined，不抛出 */
async function synthesize(deps: HelpDeps, text: string, voice: Dialect): Promise<string | undefined> {
  if (text.trim() === '') return undefined;
  try {
    const r = await deps.speech.synthesize(text, voice);
    return r.handledByBrowser ? undefined : r.url;
  } catch (err) {
    (deps.logger ?? console).warn(`[helpCard] 语音合成失败，只返回文字：${errorText(err)}`);
    return undefined;
  }
}

/** 识别一段录音；识别出错时返回 undefined */
async function transcribe(deps: HelpDeps, audio: Uint8Array, hint: Dialect): Promise<string | undefined> {
  const logger = deps.logger ?? console;
  try {
    const r = await deps.speech.transcribe(audio, { hint });
    if (r.handledByBrowser) logger.warn('[helpCard] 语音识别配置为浏览器识别，请在 ?text= 中带上浏览器的识别结果');
    return r.text.trim();
  } catch (err) {
    logger.warn(`[helpCard] 语音识别失败：${errorText(err)}`);
    return undefined;
  }
}

/** GET /api/help/presets：当前场景的 4 个常用求助按钮。没有行程卡时抛出 HelpError(409) */
export function helpPresets(deps: Pick<HelpDeps, 'store' | 'dataset' | 'realNow'>): HelpPresetsResponse {
  const state = deps.store.get();
  if (!state.tripCard) throw new HelpError(409, '还没有收到行程卡，暂时不能求助');
  const info = helpSceneOf(state, nowOf(deps, state));
  return {
    ok: true,
    scene: info.scene,
    ...(info.phase ? { phase: info.phase } : {}),
    presets: helpButtonsOf(pickHelpPresets(state, deps.dataset, info), elderDialectOf(state)),
  };
}

type CardDraft = Omit<HelpCard, 'id' | 'at' | 'dialectName' | 'dialectNote' | 'elderAudioUrl'>;

/**
 * 生成一张求助卡（POST /api/help/card）。
 * 没有行程卡时抛出 HelpError(409)，求助编号不存在时抛出 HelpError(404)；
 * 识别、模型和合成出错都不抛出：识别出错或没听清时请长辈再讲一次，模型出错时用通用模板，合成失败时只返回文字。
 */
export async function createHelpCard(deps: HelpDeps, input: HelpCardInput): Promise<HelpCardResponse> {
  const started = Date.now();
  const logger = deps.logger ?? console;
  const state = deps.store.get();
  const trip = state.tripCard;
  if (!trip) throw new HelpError(409, '还没有收到行程卡，暂时不能求助');

  const now = nowOf(deps, state);
  const info = helpSceneOf(state, now);
  const dialect = elderDialectOf(state);
  const name = dialectName(dialect);
  const voice = speechDialectOf(dialect);
  const phrases = phrasesOf(dialect);

  const finish = async (draft: CardDraft): Promise<HelpCardResult> => {
    const elderAudioUrl = await synthesize(deps, draft.elderDialect, voice);
    const base = { ...draft, dialectName: name, dialectNote: dialectNoteOf(dialect), ...(elderAudioUrl ? { elderAudioUrl } : {}) };
    const recorded =
      deps.store.get().tripCard?.orderId === trip.orderId
        ? deps.store.update((d): HelpCard | undefined => {
            if (d.tripCard?.orderId !== trip.orderId) return undefined;
            const at = nowOf(deps, d);
            const card: HelpCard = { id: `help-${d.version + 1}`, at, ...base };
            d.help = { orderId: trip.orderId, card: structuredClone(card), replies: [] };
            const text = `${eldersTitleOf(d)}正在向工作人员求助：${card.need}`;
            appendTimeline(d, { at, text, source: 'elder' });
            // 同样的求助还有一条未处理的通知时（如连点同一个常用求助按钮），只更新它的时间，不再多一条
            const open = d.notifications.find((n) => n.kind === HELP_NOTIFICATION_KIND && !n.handled && n.text === text);
            if (open) open.at = at;
            else appendNotification(d, { kind: HELP_NOTIFICATION_KIND, text, at });
            return card;
          })
        : undefined;
    // 生成期间行程卡换了（如一键重置）：只返回卡片，不写入状态
    const card = recorded ?? { id: `help-${state.version}-unsaved`, at: now, ...base };
    return {
      ok: true,
      recognized: true,
      card,
      elderDialect: card.elderDialect,
      ...(card.elderAudioUrl ? { elderAudioUrl: card.elderAudioUrl } : {}),
      ms: Date.now() - started,
    };
  };

  // 常用求助按钮：套用模板，不调用模型
  if (input.kind === 'preset') {
    const preset = deps.dataset.getHelpPreset(input.presetId);
    if (!preset) throw new HelpError(404, '没有这个求助按钮');
    const text = presetHelpText(preset, helpVarsOf(state, now, info, preset));
    return finish({ source: 'preset', presetId: preset.id, label: preset.label, text, need: helpNeedOf(text), elderDialect: phrases.showCard });
  }

  const retry = async (reason: HelpCardRetry['reason'], heard?: string): Promise<HelpCardRetry> => {
    const retryAudioUrl = await synthesize(deps, phrases.retry, voice);
    return {
      ok: true,
      recognized: false,
      reason,
      ...(heard ? { heard } : {}),
      retryDialect: phrases.retry,
      retryMandarin: CMN_PHRASES.retry,
      ...(retryAudioUrl ? { retryAudioUrl } : {}),
      presets: helpButtonsOf(pickHelpPresets(state, deps.dataset, info), dialect),
      ms: Date.now() - started,
    };
  };

  // 识别：浏览器已经识别好时直接用文字
  const heard = input.kind === 'text' ? input.text.trim() : await transcribe(deps, input.audio, voice);
  if (heard === undefined) return retry('asrError');
  if (meaningfulLength(heard) < MIN_QUESTION_CHARS) return retry('empty', heard);

  // 写成普通话求助卡
  let out: ReturnType<typeof interpretHelpCardOutput>;
  try {
    const res = await deps.gateway.responses('helpCard', {
      developer: buildHelpCardDeveloper(state, now, info),
      input: helpCardInput(heard),
      textFormat: HELP_CARD_TEXT_FORMAT,
    });
    out = interpretHelpCardOutput(res.outputText, name);
    if (!out) logger.warn(`[helpCard] 模型没有给出求助卡，用通用模板：${res.outputText.slice(0, 80)}`);
    else if (!out.parsed) logger.warn(`[helpCard] 模型输出不是约定的 JSON，当作求助卡全文：${res.outputText.slice(0, 80)}`);
  } catch (err) {
    logger.warn(`[helpCard] 模型没有响应，用通用模板：${errorText(err)}`);
  }
  if (!out) {
    const text = fallbackHelpCardText(name, heard);
    return finish({ source: 'fallback', text, need: helpNeedOf(text), heard, elderDialect: phrases.showCard });
  }
  const elderDialect = out.needDialect ? `${withPeriod(out.needDialect)}${phrases.showCard}` : phrases.showCard;
  return finish({ source: 'model', text: out.text, need: out.need, heard, elderDialect });
}

/**
 * 翻译工作人员的一次回答（POST /api/help/reply）。
 * 还没有求助卡（或求助卡属于之前的行程卡）时抛出 HelpError(409)；
 * 识别不了时请工作人员再说一遍并提供文字输入框；模型出错时用普通话原文朗读；合成失败时只返回文字。
 */
export async function replyToHelp(deps: HelpDeps, input: HelpReplyInput): Promise<HelpReplyResponse> {
  const started = Date.now();
  const logger = deps.logger ?? console;
  const state = deps.store.get();
  const help = state.help;
  if (!help || !state.tripCard || help.orderId !== state.tripCard.orderId) {
    throw new HelpError(409, '还没有求助卡，请先在长辈端点“求助”');
  }
  const now = nowOf(deps, state);
  const dialect = elderDialectOf(state);
  const voice = speechDialectOf(dialect);

  const retry = (reason: HelpReplyRetry['reason'], heard?: string): HelpReplyRetry => ({
    ok: true,
    recognized: false,
    reason,
    ...(heard ? { heard } : {}),
    retryMandarin: STAFF_RETRY_MANDARIN,
    allowText: true,
    ms: Date.now() - started,
  });

  const typed = input.kind === 'text' && input.typed;
  const heard = input.kind === 'text' ? input.text.trim() : await transcribe(deps, input.audio, 'cmn');
  if (heard === undefined) return retry('asrError');
  // 手打的文字一个字也算（如“对”）；语音太短多半是杂音
  if (meaningfulLength(heard) < (typed ? 1 : MIN_QUESTION_CHARS)) return retry('empty', heard);

  let mandarin = heard;
  let dialectText = heard;
  let translated = false;
  if (isCantonese(dialect)) {
    try {
      const res = await deps.gateway.responses('helpCard', {
        developer: buildHelpReplyDeveloper(state, now, helpSceneOf(state, now), help.card),
        input: helpReplyInput(heard, typed),
        textFormat: HELP_REPLY_TEXT_FORMAT,
      });
      const r = interpretHelpReplyOutput(res.outputText, heard);
      if (r) {
        mandarin = r.mandarin;
        dialectText = r.dialect;
        translated = true;
      } else {
        logger.warn(`[helpCard] 模型没有给出翻译，用普通话原文朗读：${res.outputText.slice(0, 80)}`);
      }
    } catch (err) {
      logger.warn(`[helpCard] 翻译时模型没有响应，用普通话原文朗读：${errorText(err)}`);
    }
  }

  const audioUrl = await synthesize(deps, dialectText, voice);
  const base: Omit<HelpReply, 'id' | 'at'> = { heard, mandarin, dialect: dialectText, ...(audioUrl ? { audioUrl } : {}), typed, translated };
  const cardId = help.card.id;
  const recorded =
    deps.store.get().help?.card.id === cardId
      ? deps.store.update((d): HelpReply | undefined => {
          if (!d.help || d.help.card.id !== cardId || d.tripCard?.orderId !== help.orderId) return undefined;
          const at = nowOf(deps, d);
          const reply: HelpReply = { id: `hr-${d.version + 1}-${d.help.replies.length + 1}`, at, ...base };
          d.help.replies.push(structuredClone(reply));
          appendTimeline(d, { at, text: `工作人员回答：${mandarin}`, source: 'elder' });
          return reply;
        })
      : undefined;
  // 翻译期间求助卡换了：只返回结果，不写入状态
  const reply = recorded ?? { id: `hr-${state.version}-unsaved`, at: now, ...base };
  const answer: HelpReplyAnswer = {
    ok: true,
    recognized: true,
    cardId,
    reply,
    mandarin: reply.mandarin,
    dialect: reply.dialect,
    ...(reply.audioUrl ? { audioUrl: reply.audioUrl } : {}),
    ms: Date.now() - started,
  };
  return answer;
}
