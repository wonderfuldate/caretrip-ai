// 长辈问答 ElderAssistant（design.md 组件 9；需求 12.1～12.6；任务 6.3）。
// - 常见问题按钮：直接用行程卡编译时生成的答案和预合成的语音（pickFaq 按当天日期挑选），不调用模型；
//   语音还没预合成好时现场合成一次。
// - 自由提问：录音 → 语音识别（提示长辈的方言）→ elderQa 模型只依据出行资料回答 → 合成语音。
//   浏览器已经识别好时直接给文字，跳过服务端识别。
//   模型输出 { answerDialect, answerMandarin, unsure }（json_schema 结构化输出，zod 校验）；
//   输出不是 JSON 时把文字当作回答，空输出或解析不了的 JSON 按“不确定”处理；
//   unsure 为 true 时保证回答里讲明“不确定”，并引导长辈用求助卡或联系子女（需求 12.4）。
// - 识别结果为空或太短、识别出错、模型出错或超时：用方言请长辈再说一遍，并给 3～4 个常见问题按钮
//   （需求 12.5；design.md Error Handling：长辈端说“我没听清楚，请再说一次”，本轮不修改状态）。
// - 回答的普通话对照写入看护面板时间线（来源 elder），供子女查看。
import { z } from 'zod';
import { demoNow } from '../../shared/clock';
import { pickFaq } from '../../shared/now-card';
import { dateLabel, dateText, withPeriod } from '../../shared/text';
import { addDays, addMinutes, compareIso, dateOf, fromMinutes, isValidIso, timeOf, toMinutes } from '../../shared/time';
import { dialectName } from '../../shared/trip-request';
import {
  CARE_DIMENSION_NAMES,
  type DemoState,
  type Elder,
  type ElderAskAnswer,
  type ElderAskResponse,
  type ElderAskRetry,
  type ElderFaqButton,
  type LegGuide,
  type Slot,
  type TripCard,
} from '../../shared/types';
import type { JsonSchemaFormat, ModelGateway } from '../ai';
import { attractionDayInfo, type Dataset, type Faq } from '../dataset';
import { appendTimeline } from '../demo/timeline';
import type { Dialect, SpeechService } from '../speech';
import type { StateStore } from '../state/store';
import { isCantonese, speechDialectOf } from '../tripcard/dialect';

/** 问答用到的数据集查询 */
export type QaDataset = Pick<Dataset, 'getStation' | 'getAttraction' | 'getWeather' | 'listFaq'>;

export interface ElderQaDeps {
  store: StateStore;
  dataset: QaDataset;
  /** 只用到 responses（测试时可以换成假网关） */
  gateway: Pick<ModelGateway, 'responses'>;
  speech: Pick<SpeechService, 'transcribe' | 'synthesize'>;
  logger?: Pick<Console, 'warn'>;
  /** 真实时间（毫秒），默认 Date.now；演示时间由状态中的演示时钟换算 */
  realNow?: () => number;
}

/** 一次提问：常见问题编号、浏览器已识别的文字，或录音（16kHz 单声道 WAV） */
export type ElderAskInput =
  | { kind: 'faq'; faqId: string }
  | { kind: 'text'; text: string }
  | { kind: 'audio'; audio: Uint8Array };

/** 不能回答的请求（没有行程卡、常见问题编号不存在），status 为 HTTP 状态码 */
export class ElderAskError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ElderAskError';
    this.status = status;
  }
}

/** 去掉空白和标点后少于这么多字，当作没听清楚 */
export const MIN_QUESTION_CHARS = 2;
export const MIN_FAQ_BUTTONS = 3;
export const MAX_FAQ_BUTTONS = 4;
/** 交给模型的今天剩余提醒最多条数 */
const MAX_REMINDERS = 8;

// ---------------------------------------------------------------------------
// 方言短句
// ---------------------------------------------------------------------------

interface Phrases {
  /** 请长辈再说一遍 */
  retry: string;
  /** 不确定的开头 */
  unsure: string;
  /** 引导用求助卡或联系子女 */
  guide: (childTitle: string) => string;
}

const YUE_PHRASES: Phrases = {
  retry: '我冇听清楚，唔该再讲一次。或者点下面嘅问题。',
  unsure: '呢个我唔确定。',
  guide: (child) => `你可以点“求助”问工作人员，或者打俾${child}。`,
};

const CMN_PHRASES: Phrases = {
  retry: '我没听清楚，请再说一次。也可以点下面的问题。',
  unsure: '这个我不确定。',
  guide: (child) => `您可以点“求助”问工作人员，或者打给${child}。`,
};

/** 长辈方言的短句：粤语用粤语口语，其他都用普通话（方言改写目前只支持粤语） */
const phrasesOf = (dialect: string): Phrases => (isCantonese(dialect) ? YUE_PHRASES : CMN_PHRASES);

/** 去掉空白、标点和符号后的字数 */
export function meaningfulLength(text: string): number {
  return text.replace(/[\s\p{P}\p{S}]/gu, '').length;
}

/** 保证“不确定”的回答讲明不确定，并引导用求助卡或联系子女（需求 12.4） */
function withUnsureGuidance(text: string, p: Phrases, childTitle: string): string {
  let t = text.trim();
  if (!/确定/.test(t)) t = `${p.unsure}${t}`;
  if (!/求助|打(俾|畀|给)/.test(t)) t = `${withPeriod(t)}${p.guide(childTitle)}`;
  return t;
}

// ---------------------------------------------------------------------------
// 模型输出
// ---------------------------------------------------------------------------

export const ELDER_QA_TEXT_FORMAT: JsonSchemaFormat = {
  type: 'json_schema',
  name: 'elder_answer',
  schema: {
    type: 'object',
    properties: {
      answerDialect: { type: 'string', description: '用长辈方言口语写的回答，用于播报和大字显示' },
      answerMandarin: { type: 'string', description: 'answerDialect 的普通话对照，给子女看' },
      unsure: { type: 'boolean', description: '出行资料中没有答案或问题超出范围时为 true' },
    },
    required: ['answerDialect', 'answerMandarin', 'unsure'],
    additionalProperties: false,
  },
};

const QaOutputSchema = z.object({
  answerDialect: z.string(),
  answerMandarin: z.string().default(''),
  unsure: z.boolean().default(false),
});

export interface QaAnswer {
  answerDialect: string;
  answerMandarin: string;
  unsure: boolean;
}

/** 从模型输出中取出回答 JSON（容忍 ```json 代码块和前后多余的文字）；不是合法 JSON、字段不对或回答为空时返回 undefined */
export function parseQaJson(outputText: string): QaAnswer | undefined {
  const t = outputText.trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(t.slice(start, end + 1));
  } catch {
    return undefined;
  }
  const parsed = QaOutputSchema.safeParse(json);
  if (!parsed.success) return undefined;
  const answerDialect = parsed.data.answerDialect.trim();
  if (answerDialect === '') return undefined;
  return { answerDialect, answerMandarin: parsed.data.answerMandarin.trim() || answerDialect, unsure: parsed.data.unsure };
}

/**
 * 整理模型的回答（简单兜底，不做复杂降级）：
 * - JSON 合法时用它，answerMandarin 为空时用方言回答代替；
 * - 不是 JSON 的纯文字当作回答，方言和普通话对照都用它；
 * - 空输出或解析不了的 JSON 按“不确定”处理；
 * - unsure 为 true 时保证讲明“不确定”，并引导用求助卡或联系子女。
 */
export function interpretQaOutput(outputText: string, dialect: string, childTitle: string): QaAnswer & { parsed: boolean } {
  const p = phrasesOf(dialect);
  const json = parseQaJson(outputText);
  const text = outputText.trim();
  let answer: QaAnswer;
  if (json) answer = json;
  else if (text !== '' && !text.includes('{')) answer = { answerDialect: text, answerMandarin: text, unsure: false };
  else answer = { answerDialect: '', answerMandarin: '', unsure: true };
  if (answer.unsure) {
    answer = {
      answerDialect: withUnsureGuidance(answer.answerDialect, p, childTitle),
      answerMandarin: withUnsureGuidance(answer.answerMandarin, CMN_PHRASES, childTitle),
      unsure: true,
    };
  }
  return { ...answer, parsed: json !== undefined };
}

// ---------------------------------------------------------------------------
// 常见问题按钮
// ---------------------------------------------------------------------------

/** 这一天适合显示哪类常见问题：乘车当天和行程开始前为 travelDay，有安排的游玩日为 tourDay，其余为 any */
export function faqSceneOn(card: Pick<TripCard, 'legs' | 'days'>, date: string): Faq['when'] {
  const departDates = card.legs.map((l) => dateOf(l.departAt)).sort();
  if (departDates.includes(date)) return 'travelDay';
  if (departDates[0] !== undefined && date < departDates[0]) return 'travelDay';
  if (card.days.some((d) => d.date === date && d.slots.length > 0)) return 'tourDay';
  return 'any';
}

/**
 * 没听清楚时给的 3～4 个常见问题按钮：按当天的场景从 faq.json 挑选（按 order 排序），只取行程卡里有答案的；
 * 不够 3 个时用其他常见问题补足。
 */
export function pickRetryFaqs(card: Pick<TripCard, 'legs' | 'days' | 'faq'>, dataset: Pick<Dataset, 'listFaq'>, date: string): ElderFaqButton[] {
  const answered = new Set(card.faq.map((f) => f.id));
  const out: ElderFaqButton[] = [];
  const add = (f: Faq) => {
    if (out.length >= MAX_FAQ_BUTTONS || !answered.has(f.id) || out.some((x) => x.id === f.id)) return;
    out.push({ id: f.id, label: pickFaq(card.faq, f.id, date)?.label ?? f.label });
  };
  const scene = faqSceneOn(card, date);
  const first = scene === 'any' ? dataset.listFaq().filter((f) => f.when === 'any') : dataset.listFaq(scene);
  first.forEach(add);
  if (out.length < MIN_FAQ_BUTTONS) dataset.listFaq().forEach(add);
  return out;
}

// ---------------------------------------------------------------------------
// 出行资料（交给模型的上下文）
// ---------------------------------------------------------------------------

const DIRECTION_NAMES = { outbound: '去程', return: '返程' } as const;
const modeName = (g: Pick<LegGuide, 'mode'>) => (g.mode === 'train' ? '高铁' : '飞机');
const departVerb = (g: Pick<LegGuide, 'mode'>) => (g.mode === 'train' ? '开车' : '起飞');

/** 今天、明天、昨天；其他日子为空 */
function dayWord(date: string, today: string): string {
  if (date === today) return '今天';
  if (date === addDays(today, 1)) return '明天';
  if (date === addDays(today, -1)) return '昨天';
  return '';
}

/** 10月28日周三（今天） */
function dayText(date: string, today: string): string {
  const w = dayWord(date, today);
  return `${dateText(date)}${w ? `（${w}）` : ''}`;
}

/** 10月28日周三（今天）08:50 */
function whenText(iso: string, today: string): string {
  return `${dayText(dateOf(iso), today)} ${timeOf(iso)}`;
}

function nonEmpty<T>(items: readonly (T | undefined | null | false | '')[]): T[] {
  return items.filter((x): x is T => x !== undefined && x !== null && x !== false && x !== '');
}

/** 正在提问的长辈：行程卡的主联系人 */
export function askingElder(state: Pick<DemoState, 'request' | 'tripCard'>): Elder | undefined {
  const elders = state.request?.elders ?? [];
  return elders.find((e) => e.id === state.tripCard?.primaryElderId) ?? elders.find((e) => e.isPrimary) ?? elders[0];
}

function slotLine(s: Slot): string {
  const parts = [`${s.end ? `${s.start}～${s.end}` : s.start} ${s.attractionName ?? s.text}`];
  if (s.attractionName && s.text !== s.attractionName) parts.push(s.text);
  const t = s.localTransport;
  if (t && t.minutes > 0) {
    const leave = fromMinutes(toMinutes(s.start) - t.minutes);
    parts.push(`从酒店${t.mode}约 ${t.minutes} 分钟，${leave} 出门`);
  }
  if (s.entryMethod) parts.push(`入园：${s.entryMethod}`);
  if (s.entrance) parts.push(`入口：${s.entrance}`);
  if (s.aids && s.aids.length > 0) parts.push(`代步：${s.aids.join('、')}`);
  if (s.ticketNote) parts.push(`门票：${s.ticketNote}`);
  return `- ${parts.join('；')}`;
}

function legLine(state: DemoState, g: LegGuide, today: string): string {
  const leg = state.plan?.legs.find((l) => l.id === g.legId);
  const from = leg?.fromTerminal ? `${g.fromName} ${leg.fromTerminal}` : g.fromName;
  const to = leg?.toTerminal ? `${g.toName} ${leg.toTerminal}` : g.toName;
  const arrive = dateOf(g.arriveAt) === dateOf(g.departAt) ? timeOf(g.arriveAt) : whenText(g.arriveAt, today);
  const parts = [
    `${DIRECTION_NAMES[g.direction]}：${modeName(g)} ${g.productId}${leg ? `（${leg.carrier}，${leg.seatClassName}）` : ''}`,
    `${whenText(g.departAt, today)} 从${from}${departVerb(g)}，${arrive} 到${to}`,
    `建议 ${whenText(g.leaveAt, today)} 出门`,
    `座位 ${g.seatText}`,
  ];
  if (g.delayMin > 0) parts.push(`晚点 ${g.delayMin} 分钟，预计 ${timeOf(addMinutes(g.arriveAt, g.delayMin))} 到`);
  if (g.current >= g.steps.length) {
    parts.push('这段已经走完');
  } else if (g.current > 0 || dateOf(g.departAt) === today) {
    const step = g.steps[g.current];
    if (step) parts.push(`陪行进行到第 ${g.current + 1} 步“${step.title}”：${step.mandarin}`);
  }
  return `- ${parts.join('；')}`;
}

/**
 * 交给 elderQa 模型的出行资料（design.md 组件 9：行程卡摘要、当天行程、当前陪行步骤、相关车站或机场数据、天气和画像）：
 * 现在的演示时间、长辈和子女、画像、行程概要、每段大交通（出门时间、车次、座位、当前陪行步骤、晚点）、接站、酒店、
 * 今天和明天的安排、其他日子的安排、今天和明天去的景点、今天和明天乘车的车站或机场、天气、今天剩下的提醒，
 * 以及常见问题按当天挑选的标准答案。
 */
export function buildElderQaContext(state: DemoState, dataset: QaDataset, now: string): string {
  const card = state.tripCard;
  const r = state.request;
  const plan = state.plan;
  const today = dateOf(now);
  const tomorrow = addDays(today, 1);
  const elders = r?.elders ?? [];
  const titleOf = (id: string) => elders.find((e) => e.id === id)?.title ?? id;
  const out: string[] = [];

  out.push(`现在（演示时间）：${dateText(today)} ${timeOf(now)}`);

  out.push('', '【长辈】');
  for (const e of elders) {
    out.push(
      `- ${e.title}：${e.name}${e.age !== undefined ? `，${e.age} 岁` : ''}，讲${dialectName(e.dialect)}` +
        `${e.id === askingElder(state)?.id ? '，现在用手机问你问题的就是这位' : ''}`,
    );
  }
  if (r) {
    out.push(
      `- 下单的子女：${r.childTitle}（长辈手机上有“打给${r.childTitle}”按钮）；紧急联系人：${r.emergencyContact.name} ${r.emergencyContact.phone}`,
    );
  }

  out.push('', '【长辈出行画像】');
  const profile = state.profile.map((p) => `- ${titleOf(p.elderId)}·${CARE_DIMENSION_NAMES[p.dimension] ?? p.dimension}：${p.text}`);
  out.push(...(profile.length > 0 ? profile : ['（暂无）']));

  if (r) {
    out.push(
      '',
      '【这次出行】',
      `${r.origin} → ${plan?.destination ?? r.destination ?? '目的地未定'}，${r.departDate} 出发${r.returnDate ? `，${r.returnDate} 回来` : ''}`,
    );
    if (card?.overview.mandarin) out.push(card.overview.mandarin);
  }
  if (!card) return out.join('\n');

  out.push('', '【大交通】', ...card.legs.map((g) => legLine(state, g, today)));

  const pk = plan?.pickup;
  if (pk) {
    const meet = isValidIso(pk.meetAt) ? whenText(pk.meetAt, today) : pk.meetAt;
    out.push(
      '',
      '【接站】',
      `${pk.type === 'car' ? '接站专车' : '家人接站'}：${pk.name}${pk.phone ? `，电话 ${pk.phone}` : ''}，${meet} 在${pk.meetPoint}等` +
        (pk.car ? `；${pk.car.vehicle}，车牌 ${pk.car.plate}` : ''),
    );
  }

  const h = plan?.hotel;
  if (h) {
    out.push(
      '',
      '【酒店】',
      `${h.name}（${h.roomName}）：${h.address}；${h.metro}；${h.checkIn} 入住，${h.checkOut} 退房；适老：${h.elderTagNames.join('、') || '无'}`,
    );
  }

  for (const date of [today, tomorrow]) {
    out.push('', `【${dayWord(date, today)}的安排】${dateText(date)}`);
    const dc = card.dayCards.find((d) => d.date === date);
    const day = card.days.find((d) => d.date === date);
    if (dc) out.push(`概要：${dc.mandarin}`);
    if (day) out.push(...day.slots.map(slotLine));
    if (!dc && !day) out.push('（没有安排）');
  }

  const others = card.dayCards.filter((d) => d.date !== today && d.date !== tomorrow);
  if (others.length > 0) out.push('', '【其他日子的安排】', ...others.map((d) => `- ${d.title}：${d.mandarin}`));

  // 今天和明天去的景点
  const spots: string[] = [];
  for (const date of [today, tomorrow]) {
    const ids = new Set(card.days.find((d) => d.date === date)?.slots.map((s) => s.attractionId).filter((id): id is string => !!id));
    for (const id of ids) {
      const a = dataset.getAttraction(id);
      if (!a) continue;
      const info = attractionDayInfo(a, date);
      const oh = info.openHours;
      const open = info.closed
        ? `当天不开放（${info.closedReason ?? '闭馆'}）`
        : oh
          ? `开放 ${oh.open}～${oh.close}${oh.lastEntry ? `，最晚 ${oh.lastEntry} 入园` : ''}`
          : '';
      const aids = a.mobilityAids.map((m) => `${m.name}（${m.priceNote ?? `${m.price} 元`}，${m.note}）`).join('、');
      const events = info.events.map((e) => `${e.name} ${e.time}（${e.description}）`).join('、');
      spots.push(
        `- ${a.name}（${dateLabel(date)}）：` +
          nonEmpty([
            open,
            `入园：${a.entryMethod}`,
            `入口：${a.entrance}`,
            `台阶：${a.stairs}`,
            aids && `代步：${aids}`,
            `少台阶路线：${a.accessibleRoute}`,
            `卫生间：${a.toilets}`,
            `休息：${a.restPoints}`,
            events && `当天活动：${events}`,
          ]).join('；'),
      );
    }
  }
  if (spots.length > 0) out.push('', '【景点资料】', ...spots);

  // 今天和明天乘车的车站和机场，以及正在走的那段
  const stationIds = new Set<string>();
  for (const g of card.legs) {
    const near = [today, tomorrow].includes(dateOf(g.departAt)) || (g.current > 0 && g.current < g.steps.length);
    const leg = plan?.legs.find((l) => l.id === g.legId);
    if (near && leg) [leg.fromId, leg.toId].forEach((id) => stationIds.add(id));
  }
  const stations = [...stationIds].flatMap((id) => {
    const s = dataset.getStation(id);
    if (!s) return [];
    const ps = s.priorityService;
    return [
      `- ${s.name}：` +
        [
          `怎么到：${s.access}`,
          `${s.kind === 'rail' ? '进站' : '出发层'}：${s.entrance}`,
          `安检：${s.security}`,
          `${s.kind === 'rail' ? '候车' : '值机'}：${s.waitingArea}`,
          `${s.kind === 'rail' ? '检票口' : '登机口'}：${s.gates}`,
          `${ps.name}：${ps.location}${ps.phone ? `，电话 ${ps.phone}` : ''}`,
          `电梯：${s.elevators}`,
          `无障碍通道：${s.accessibleRoute}`,
          `卫生间：${s.toilets}`,
          `${s.kind === 'rail' ? '出站' : '到达层'}：${s.exit}`,
          `接站点：${s.pickupPoints.map((p) => `${p.name}（${p.location}）`).join('、')}`,
        ].join('；'),
    ];
  });
  if (stations.length > 0) out.push('', '【车站和机场】', ...stations);

  // 天气：目的地和出发地，今天、明天和行程中的每一天
  const cities = [...new Set(nonEmpty([plan?.destination ?? r?.destination, r?.origin]))];
  const dates = [...new Set([today, tomorrow, ...card.dayCards.map((d) => d.date)])].sort();
  const weather = cities.flatMap((city) =>
    dates.flatMap((date) => {
      const w = dataset.getWeather(city, date);
      if (!w) return [];
      return [
        `- ${city} ${dayText(date, today)}：${w.weather}，${w.tempLow}～${w.tempHigh}℃，${w.wind}；穿衣：${w.clothing}` +
          (w.tips.length > 0 ? `；${w.tips.join('，')}` : ''),
      ];
    }),
  );
  if (weather.length > 0) out.push('', '【天气】', ...weather);

  const reminders = card.reminders
    .filter((x) => dateOf(x.triggerAt) === today && compareIso(x.triggerAt, now) >= 0 && x.status === 'scheduled')
    .sort((a, b) => compareIso(a.triggerAt, b.triggerAt))
    .slice(0, MAX_REMINDERS);
  if (reminders.length > 0) out.push('', '【今天接下来的提醒】', ...reminders.map((x) => `- ${timeOf(x.triggerAt)} ${x.mandarin}`));

  const faqIds = [...new Set(card.faq.map((f) => f.id))];
  const faqs = faqIds.flatMap((id) => {
    const f = pickFaq(card.faq, id, today);
    return f ? [`- ${f.question}：${f.answerMandarin}`] : [];
  });
  if (faqs.length > 0) out.push('', '【常见问题的标准答案】（按今天挑选）', ...faqs);

  return out.join('\n');
}

// ---------------------------------------------------------------------------
// 提示词
// ---------------------------------------------------------------------------

export interface QaPromptOptions {
  /** 提问长辈的称呼，如 妈妈 */
  elderTitle: string;
  /** 子女的称呼，如 女儿 */
  childTitle: string;
  /** 长辈方言代码，如 yue */
  dialect: string;
}

/** elderQa 的规则（developer 消息的前半部分，后面接【出行资料】） */
export function elderQaRules({ elderTitle: t, childTitle: c, dialect }: QaPromptOptions): string {
  const yue = isCantonese(dialect);
  const lang = yue ? '广州话（粤语）' : '普通话';
  const style = yue
    ? '3. 用地道的广州话口语回答，像家里后生同长辈倾偈咁讲；全部用简体字书写，粤语字也用简体（嘅、啲、咗、喺、嚟、冇、佢哋、系、揾、俾），不要用繁体字。'
    : '3. 用简单、亲切的普通话口语回答；answerDialect 和 answerMandarin 写成一样。';
  const unsure = yue ? '唔确定' : '不确定';
  const example = yue
    ? `{"answerDialect":"呢个我唔确定。你可以点“求助”问工作人员，或者打俾${c}。","answerMandarin":"这个我不确定。您可以点“求助”问工作人员，或者打给${c}。","unsure":true}`
    : `{"answerDialect":"这个我不确定。您可以点“求助”问工作人员，或者打给${c}。","answerMandarin":"这个我不确定。您可以点“求助”问工作人员，或者打给${c}。","unsure":true}`;
  return [
    `你是“孝行”App 里陪长辈出行的语音助手。正在问你问题的是${t}，${t}讲${lang}，看字吃力，也不会打字。问题来自语音识别，可能有同音错字，请按意思理解。你的回答会用${lang}语音读给${t}听，也会用大字显示在手机上。`,
    '规则：',
    '1. 只依据下面【出行资料】回答：订单和每日行程、车次航班、车站和机场、景点、酒店、接站、天气、长辈出行画像和常见问题的标准答案。资料里没有的时间、地点、车次、价格、电话和天气，一律不要编。',
    `2. 资料里找不到答案，或者问题超出这次出行的范围时，unsure 为 true：明确讲“${unsure}”，再请${t}点“求助”问身边的工作人员，或者点“打给${c}”。身体不舒服、迷路、找不到同行的人等急事，请${t}马上打给${c}，或者找身边的工作人员。能从资料确定答案时 unsure 为 false。`,
    style,
    '4. 要短：answerDialect 一般不超过 60 个字，最多 3 句，先讲最要紧的一件事（几点、去哪里、坐什么车）。不要客套话，不要列表、括号说明和表情符号。',
    '5. 时间（如 07:40）、车次和航班号、车厢和座位、站名、航站楼、景点名、酒店名、电话号码和温度照抄资料，阿拉伯数字不要改成中文。说时间时讲清楚是今天还是明天。',
    '6. 常见问法：问几点出门，答建议出门时间、车次和开车（起飞）时间；问今天去哪里，答当天的景点和出门时间；问天气冷不冷（如“北京冻唔冻”），答温度和要穿什么衣服。',
    '7. answerMandarin 是 answerDialect 的普通话对照，意思完全相同，给子女看。',
    '8. 只输出 JSON：{"answerDialect": "…", "answerMandarin": "…", "unsure": true 或 false}。',
    '示例（资料里没有餐厅信息时）：',
    `问：附近有${yue ? '冇好食嘅' : '没有好吃的'}？`,
    `答：${example}`,
  ].join('\n');
}

/** elderQa 的 developer 消息：规则加出行资料 */
export function buildElderQaDeveloper(state: DemoState, dataset: QaDataset, now: string): string {
  const elder = askingElder(state);
  const rules = elderQaRules({
    elderTitle: elder?.title.trim() || '长辈',
    childTitle: state.request?.childTitle.trim() || '孩子',
    dialect: elder?.dialect || 'yue',
  });
  return `${rules}\n\n【出行资料】\n${buildElderQaContext(state, dataset, now)}`;
}

/** elderQa 的 user 消息 */
export function elderQaInput(question: string): string {
  return `长辈的问题（语音识别结果，可能有同音错字）：${question}`;
}

// ---------------------------------------------------------------------------
// askElder
// ---------------------------------------------------------------------------

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 合成一句话；合成失败或由浏览器朗读时返回 undefined，不抛出 */
async function synthesize(deps: ElderQaDeps, text: string, voice: Dialect): Promise<string | undefined> {
  if (text.trim() === '') return undefined;
  try {
    const r = await deps.speech.synthesize(text, voice);
    return r.handledByBrowser ? undefined : r.url;
  } catch (err) {
    (deps.logger ?? console).warn(`[elderQa] 语音合成失败，只返回文字：${errorText(err)}`);
    return undefined;
  }
}

/** 把一次问答写入看护面板时间线；行程卡已经换了（如提问期间一键重置）时不写 */
function recordTimeline(deps: ElderQaDeps, orderId: string, text: string): void {
  if (deps.store.get().tripCard?.orderId !== orderId) return;
  deps.store.update((d) => {
    if (d.tripCard?.orderId !== orderId) return;
    appendTimeline(d, { at: demoNow(d.clock, (deps.realNow ?? Date.now)()), text, source: 'elder' });
  });
}

/**
 * 回答长辈的一次提问（POST /api/elder/ask）。
 * 没有行程卡时抛出 ElderAskError(409)，常见问题编号不存在时抛出 ElderAskError(404)；
 * 识别、模型和合成出错都不抛出：识别或模型出错时请长辈再说一遍，合成失败时只返回文字。
 */
export async function askElder(deps: ElderQaDeps, input: ElderAskInput): Promise<ElderAskResponse> {
  const started = Date.now();
  const logger = deps.logger ?? console;
  const state = deps.store.get();
  const card = state.tripCard;
  if (!card) throw new ElderAskError(409, '还没有收到行程卡，暂时不能提问');

  const now = demoNow(state.clock, (deps.realNow ?? Date.now)());
  const today = dateOf(now);
  const elder = askingElder(state);
  const elderTitle = elder?.title.trim() || '长辈';
  const childTitle = state.request?.childTitle.trim() || '孩子';
  const dialect = elder?.dialect || 'yue';
  const voice = speechDialectOf(dialect);
  const phrases = phrasesOf(dialect);

  const retry = async (reason: ElderAskRetry['reason'], question?: string): Promise<ElderAskRetry> => {
    const retryAudioUrl = await synthesize(deps, phrases.retry, voice);
    return {
      ok: true,
      recognized: false,
      reason,
      ...(question ? { question } : {}),
      retryDialect: phrases.retry,
      retryMandarin: CMN_PHRASES.retry,
      ...(retryAudioUrl ? { retryAudioUrl } : {}),
      faqs: pickRetryFaqs(card, deps.dataset, today),
      ms: Date.now() - started,
    };
  };

  // 常见问题按钮：预生成的答案和语音，不调用模型
  if (input.kind === 'faq') {
    const f = pickFaq(card.faq, input.faqId, today);
    if (!f) throw new ElderAskError(404, '没有这个常见问题');
    const audioUrl = f.audioUrl ?? (await synthesize(deps, f.answerDialect, voice));
    recordTimeline(deps, card.orderId, `${elderTitle}点了常见问题“${f.question}”。AI 回答：${f.answerMandarin}`);
    const answer: ElderAskAnswer = {
      ok: true,
      recognized: true,
      source: 'faq',
      faqId: f.id,
      question: f.label,
      answerDialect: f.answerDialect,
      answerMandarin: f.answerMandarin,
      unsure: false,
      ...(audioUrl ? { audioUrl } : {}),
      ms: Date.now() - started,
    };
    return answer;
  }

  // 识别：浏览器已经识别好时直接用文字
  let question: string;
  if (input.kind === 'text') {
    question = input.text.trim();
  } else {
    try {
      const r = await deps.speech.transcribe(input.audio, { hint: voice });
      if (r.handledByBrowser) logger.warn('[elderQa] 语音识别配置为浏览器识别，请在 ?text= 中带上浏览器的识别结果');
      question = r.text.trim();
    } catch (err) {
      logger.warn(`[elderQa] 语音识别失败：${errorText(err)}`);
      return retry('asrError');
    }
  }
  if (meaningfulLength(question) < MIN_QUESTION_CHARS) return retry('empty', question);

  // 回答：只依据出行资料
  let outputText: string;
  try {
    const res = await deps.gateway.responses('elderQa', {
      developer: buildElderQaDeveloper(state, deps.dataset, now),
      input: elderQaInput(question),
      textFormat: ELDER_QA_TEXT_FORMAT,
    });
    outputText = res.outputText;
  } catch (err) {
    logger.warn(`[elderQa] 模型没有响应，请长辈再说一次：${errorText(err)}`);
    return retry('modelError', question);
  }
  const qa = interpretQaOutput(outputText, dialect, childTitle);
  if (!qa.parsed) logger.warn(`[elderQa] 模型输出不是约定的 JSON，按${qa.unsure ? '不确定' : '纯文字回答'}处理：${outputText.slice(0, 80)}`);

  const audioUrl = await synthesize(deps, qa.answerDialect, voice);
  recordTimeline(deps, card.orderId, `${elderTitle}问：“${question}”。AI 回答${qa.unsure ? '（不确定）' : ''}：${qa.answerMandarin}`);
  return {
    ok: true,
    recognized: true,
    source: 'model',
    question,
    answerDialect: qa.answerDialect,
    answerMandarin: qa.answerMandarin,
    unsure: qa.unsure,
    ...(audioUrl ? { audioUrl } : {}),
    ms: Date.now() - started,
  };
}
