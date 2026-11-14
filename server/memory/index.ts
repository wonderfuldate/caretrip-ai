// 回忆短片 MemoryReel（需求 23.1～23.3；design.md 组件 13；任务 13.2）。轻量做法，不在服务端合成视频：
// - 短片是一组场景：照片 + 日期地点小标签 + 一句旁白（方言语音）+ 字幕。两端页面按时间轴播放（幻灯片 + 缓慢推拉），
//   子女端在浏览器里用 canvas + MediaRecorder 录成 webm 供下载。
// - 场景按每日行程从第一天排到最后一天，共 5～8 个：开头是出发（车站或机场），每个游玩日 1～2 张景点照片，结尾是回家。
//   游玩日优先用长辈当天拍的照片（state.photos），没有就用 server/data/memory/memory.json 里对应景点的预置照片，
//   再没有就用一张还没用过的中性旅途照片（车站、机场）；绝不用标了别的景点的照片，都没有时这一天不出场景。
// - 旁白：一次 dialect 模型调用写出全部场景的粤语旁白（女儿的口吻）和普通话字幕；模型失败或条数不对时用模板句兜底。
// - 语音：每个场景合成一次（并行，有 tts 缓存），失败的场景没有 audioUrl。每张停留 max(4 秒, 语音时长 + 0.8 秒)，
//   语音时长按 mp3 大小估算（Edge 输出 48kbps），总长不足 30 秒时按比例拉长。
// - 状态写在 state.memory：生成中 generating（带进度）→ ready；没有可用照片或意外出错时 failed（带原因，可以重试）。
//   一键重置会换掉整个状态，进行中的生成结束时发现 memory 已不是自己的，就不再写入。
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { demoNow } from '../../shared/clock';
import { dateOf } from '../../shared/time';
import { eldersTitle } from '../../shared/trip-request';
import type { DemoState, LegGuide, MemoryReel, MemoryScene, PhotoRecord } from '../../shared/types';
import type { JsonSchemaFormat, ModelGateway } from '../ai';
import { appendTimeline } from '../demo/timeline';
import { askingElder } from '../elder/qa';
import { isSafePhotoName } from '../elder/photo';
import type { SpeechService } from '../speech';
import type { StateStore } from '../state/store';
import { isCantonese, mapWithLimit, speechDialectOf } from '../tripcard/dialect';

/** 预置照片清单（在 server/data/memory/ 下） */
export const MEMORY_PHOTOS_FILE = 'memory.json';
/** 预置照片的地址前缀（server/routes/memory.ts 的静态路由） */
export const MEMORY_PHOTO_URL_PREFIX = '/memory-photos/';
export const MAX_SCENES = 8;
export const MIN_SCENE_MS = 4000;
export const SCENE_PAD_MS = 800;
/** 总长目标 30～60 秒：不足 30 秒时拉长每张的停留时间 */
export const MIN_TOTAL_MS = 30_000;
export const MAX_TOTAL_MS = 60_000;
/** 旁白模型的超时：整个生成目标 60 秒以内 */
export const MEMORY_MODEL_TIMEOUT_MS = 40_000;
export const MEMORY_TTS_CONCURRENCY = 4;
/** 旁白字数（提示词要求 12～25 字，校验时放宽） */
export const NARRATION_MAX_CHARS = 40;

// ---------------------------------------------------------------------------
// 预置照片
// ---------------------------------------------------------------------------

const MemoryPhotoSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  file: z.string().refine(isSafePhotoName, '文件名不合法'),
  title: z.string().min(1),
  kind: z.enum(['attraction', 'station']),
  attractionId: z.string().min(1).optional(),
  stationId: z.string().min(1).optional(),
  /** Wikimedia Commons 文件页 */
  source: z.string().url(),
  author: z.string().min(1),
  license: z.string().min(1),
  licenseUrl: z.string().url(),
});

export type MemoryPhoto = z.infer<typeof MemoryPhotoSchema>;

/** 读取预置照片清单：memory.json 不存在时为空，内容不合法时抛错；图片文件不存在的条目跳过 */
export function loadMemoryPhotos(memoryDir: string): MemoryPhoto[] {
  const file = join(memoryDir, MEMORY_PHOTOS_FILE);
  if (!existsSync(file)) return [];
  const list = z.array(MemoryPhotoSchema).parse(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
  return list.filter((p) => existsSync(join(memoryDir, p.file)));
}

const photoUrlOf = (p: MemoryPhoto): string => `${MEMORY_PHOTO_URL_PREFIX}${p.file}`;

// ---------------------------------------------------------------------------
// 场景编排（纯函数）
// ---------------------------------------------------------------------------

/** 2026-10-29 → 10月29日 */
export function dateLabelOf(date: string): string {
  const [, m, d] = date.split('-').map(Number);
  return `${m}月${d}日`;
}

/** 2026-10-29 → 10月29号（粤语模板句） */
const yueDateOf = (date: string): string => dateLabelOf(date).replace(/日$/, '号');

export type SceneRole = 'depart' | 'day' | 'home';

/** 编排出的场景（还没有旁白和语音） */
export interface ScenePlan {
  role: SceneRole;
  date: string;
  dateLabel: string;
  place: string;
  photoUrl: string;
  /** 普通话模板句 */
  caption: string;
  /** 粤语模板句 */
  captionYue: string;
  /** 照片来源：长辈拍的、回忆短片预置、通用照片 */
  photoFrom: 'elder' | 'preset' | 'generic';
}

interface Candidate {
  place: string;
  photoUrl: string;
  photoFrom: ScenePlan['photoFrom'];
}

/** 当天长辈拍的照片：长辈自己拍的在前，演示预置的在后，各按时间先后 */
function elderPhotosOn(photos: readonly PhotoRecord[], date: string): PhotoRecord[] {
  return photos
    .filter((p) => p.date === date)
    .map((p, i) => ({ p, i }))
    .sort((a, b) => Number(a.p.presetId !== undefined) - Number(b.p.presetId !== undefined) || a.p.at.localeCompare(b.p.at) || a.i - b.i)
    .map((x) => x.p);
}

const modeWord = (leg: LegGuide | undefined): string => (leg?.mode === 'flight' ? '坐飞机' : leg?.mode === 'train' ? '坐高铁' : '');

/**
 * 按每日行程编排场景：开头出发 → 每个游玩日 1～2 个 → 结尾回家，最多 8 个。
 * 没有行程卡或没有每日行程时返回空数组；没有任何可用照片的场景跳过。
 */
export function planScenes(state: Pick<DemoState, 'tripCard' | 'plan' | 'photos'>, presets: readonly MemoryPhoto[]): ScenePlan[] {
  const card = state.tripCard;
  if (!card || card.days.length === 0) return [];
  const days = [...card.days].sort((a, b) => a.date.localeCompare(b.date));
  const outbound = card.legs.find((l) => l.direction === 'outbound') ?? card.legs[0];
  const ret = [...card.legs].reverse().find((l) => l.direction === 'return');
  const planLeg = (lg: LegGuide | undefined) => (lg ? state.plan?.legs.find((l) => l.id === lg.legId) : undefined);
  const destination = state.plan?.destination ?? '';
  const photos = state.photos ?? [];
  const firstDate = outbound ? dateOf(outbound.departAt) : days[0]!.date;
  const lastDate = ret ? dateOf(ret.departAt) : days.at(-1)!.date;

  const attractionPresets = presets.filter((p) => p.kind === 'attraction');
  const stationPresets = presets.filter((p) => p.kind === 'station');
  /** 中性的旅途照片（车站、机场等，没有标景点）：兜底只用它们，绝不把别的景点的照片配到这个景点上 */
  const neutralPresets = presets.filter((p) => !p.attractionId);
  const used = new Set<string>();
  const stationPhoto = (stationId: string | undefined, avoid?: string): string | undefined => {
    const p =
      stationPresets.find((x) => x.stationId === stationId) ??
      stationPresets.find((x) => photoUrlOf(x) !== avoid) ??
      stationPresets[0];
    return p ? photoUrlOf(p) : undefined;
  };
  // 出发、回家的照片先定下来，兜底照片不和它们重复
  const departPhoto = stationPhoto(planLeg(outbound)?.fromId);
  const homePhoto = stationPhoto(planLeg(ret)?.fromId, departPhoto);
  for (const u of [departPhoto, homePhoto]) if (u) used.add(u);
  /** 景点没有照片时的兜底：还没用过的中性旅途照片；没有就不配照片（这个场景跳过） */
  const generic = (): Candidate | undefined => {
    const p = neutralPresets.find((x) => !used.has(photoUrlOf(x)));
    return p ? { place: '', photoUrl: photoUrlOf(p), photoFrom: 'generic' } : undefined;
  };

  // 每天的候选照片
  const dayCands = days.map((day) => {
    const attractions = day.slots.filter((s) => s.kind === 'attraction' && s.attractionId);
    const elder = elderPhotosOn(photos, day.date);
    const play = attractions.length > 0;
    const mainPlace = play
      ? (attractions[0]!.attractionName ?? attractions[0]!.text)
      : day.date === firstDate && outbound
        ? outbound.toName
        : day.date === lastDate && ret
          ? ret.fromName
          : day.title;
    const list: Candidate[] = elder.map((p) => ({ place: mainPlace, photoUrl: p.url, photoFrom: 'elder' }));
    if (play) {
      for (const a of attractions) {
        const p = attractionPresets.find((x) => x.attractionId === a.attractionId);
        if (p) list.push({ place: a.attractionName ?? a.text, photoUrl: photoUrlOf(p), photoFrom: 'preset' });
      }
    }
    // 同一天不重复用同一张
    const seen = new Set<string>();
    const unique = list.filter((c) => (seen.has(c.photoUrl) ? false : (seen.add(c.photoUrl), true)));
    return { day, play, mainPlace, cands: unique };
  });

  // 名额：中间最多 MAX_SCENES - 2 个。先给每个游玩日 1 个，再给非游玩日长辈拍的照片，最后给游玩日第 2 个
  const budget = MAX_SCENES - 2;
  const picks: { dayIndex: number; order: number; cand: Candidate }[] = [];
  const take = (dayIndex: number, order: number, cand: Candidate | undefined) => {
    if (!cand || picks.length >= budget) return;
    picks.push({ dayIndex, order, cand });
    used.add(cand.photoUrl);
  };
  // 先占用景点预置照片，通用照片才不会和它们重复
  for (const d of dayCands) for (const c of d.cands) if (c.photoFrom === 'preset') used.add(c.photoUrl);
  dayCands.forEach((d, i) => {
    if (!d.play) return;
    const first = d.cands[0] ?? (() => {
      const g = generic();
      return g ? { ...g, place: d.mainPlace } : undefined;
    })();
    take(i, 0, first);
  });
  dayCands.forEach((d, i) => {
    if (!d.play) take(i, 0, d.cands[0]);
  });
  dayCands.forEach((d, i) => {
    if (d.play) take(i, 1, d.cands[1]);
  });
  picks.sort((a, b) => a.dayIndex - b.dayIndex || a.order - b.order);

  const scenes: ScenePlan[] = [];
  const departPlace = outbound?.fromName ?? days[0]!.title;
  if (departPhoto) {
    const to = destination ? `去${destination}` : '';
    scenes.push({
      role: 'depart',
      date: firstDate,
      dateLabel: dateLabelOf(firstDate),
      place: departPlace,
      photoUrl: departPhoto,
      caption: `${dateLabelOf(firstDate)}，从${departPlace}出发${to}`,
      captionYue: `${yueDateOf(firstDate)}，由${departPlace}出发${to}`,
      photoFrom: stationPresets.length > 0 ? 'preset' : 'generic',
    });
  }
  for (const { dayIndex, cand } of picks) {
    const date = dayCands[dayIndex]!.day.date;
    const play = dayCands[dayIndex]!.play;
    scenes.push({
      role: 'day',
      date,
      dateLabel: dateLabelOf(date),
      place: cand.place,
      photoUrl: cand.photoUrl,
      caption: `${dateLabelOf(date)}，${cand.place}`,
      captionYue: play ? `${yueDateOf(date)}，嚟到${cand.place}` : `${yueDateOf(date)}，${cand.place}`,
      photoFrom: cand.photoFrom,
    });
  }
  const homePlace = ret?.fromName ?? days.at(-1)!.title;
  if (homePhoto) {
    const how = modeWord(ret);
    scenes.push({
      role: 'home',
      date: lastDate,
      dateLabel: dateLabelOf(lastDate),
      place: homePlace,
      photoUrl: homePhoto,
      caption: ret ? `${dateLabelOf(lastDate)}，从${homePlace}${how}回家` : `${dateLabelOf(lastDate)}，平安回家`,
      captionYue: ret ? `${yueDateOf(lastDate)}，由${homePlace}${how}返屋企` : `${yueDateOf(lastDate)}，平平安安返屋企`,
      photoFrom: stationPresets.length > 0 ? 'preset' : 'generic',
    });
  }
  return scenes;
}

// ---------------------------------------------------------------------------
// 旁白
// ---------------------------------------------------------------------------

export const MEMORY_DEVELOPER_PROMPT = [
  '你在帮“孝行”给出门旅行回来的长辈做一段回忆短片的旁白。短片是一组照片，每张照片配一句旁白，用子女的口吻讲给长辈听，粤语旁白会用语音读出来。',
  '用户消息是 JSON：{"child": 子女称呼, "elders": 长辈合称, "destination": 目的地, "note": 这次旅行的意义（可能没有）, "count": 场景数, "scenes": [{"date": 日期, "place": 地点, "kind": "depart" 出发 | "day" 游玩 | "home" 回家}, …]}。',
  '规则：',
  '1. 每个场景写一句旁白，12～25 个字，温暖、口语化，像女儿对爸妈讲话，例如：“爸妈结婚四十周年，第一次一齐去北京”。',
  '2. dialect 用广州话（粤语）口语，全部用简体字（嘅、啲、咗、喺、嚟、冇、佢哋、睇；“是”写成“系”）。绝对不要用繁体字。',
  '3. mandarin 是同一句话的普通话字幕，意思一致。',
  '4. 日期和地名照抄 scenes 里的写法（如 10月29日、故宫博物院），不要改写，不要提到 scenes 里没有的地方；不写钟点、车次、价格。',
  '5. 第一句讲出发（有 note 时可以提到它），最后一句讲平安回家，中间按顺序讲每个地方。',
  '6. 输出 JSON：{"items": [{"dialect": 粤语旁白, "mandarin": 普通话字幕}, …]}，items 的条数必须等于 count，顺序与 scenes 一致。',
].join('\n');

export const MEMORY_TEXT_FORMAT: JsonSchemaFormat = {
  type: 'json_schema',
  name: 'memory_narration',
  schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: { dialect: { type: 'string' }, mandarin: { type: 'string' } },
          required: ['dialect', 'mandarin'],
          additionalProperties: false,
        },
        description: '每个场景一句旁白，条数与 count 相同，顺序一一对应',
      },
    },
    required: ['items'],
    additionalProperties: false,
  },
};

const NarrationSchema = z.object({ items: z.array(z.object({ dialect: z.string(), mandarin: z.string() })) });

export interface Narration {
  dialect: string;
  mandarin: string;
}

/** 解析旁白：不是合法 JSON 或条数不对时返回 undefined；单条为空或太长时这一条用模板句 */
export function parseNarration(outputText: string, scenes: readonly ScenePlan[]): Narration[] | undefined {
  let json: unknown;
  try {
    json = JSON.parse(outputText);
  } catch {
    return undefined;
  }
  const parsed = NarrationSchema.safeParse(json);
  if (!parsed.success || parsed.data.items.length !== scenes.length) return undefined;
  return parsed.data.items.map((it, i) => {
    const d = it.dialect.trim();
    const m = it.mandarin.trim();
    const ok = (s: string) => s !== '' && [...s].length <= NARRATION_MAX_CHARS;
    return ok(d) && ok(m) ? { dialect: d, mandarin: m } : { dialect: scenes[i]!.captionYue, mandarin: scenes[i]!.caption };
  });
}

/** 模板句兜底 */
export const fallbackNarration = (scenes: readonly ScenePlan[]): Narration[] => scenes.map((s) => ({ dialect: s.captionYue, mandarin: s.caption }));

// ---------------------------------------------------------------------------
// 时长
// ---------------------------------------------------------------------------

/** Edge 语音的码率 48kbps = 6 字节/毫秒 */
const MP3_BYTES_PER_MS = 6;
/** 按字数估算：粤语 -20% 语速约每秒 4 个字 */
const MS_PER_CHAR = 250;

/** 语音时长：有 mp3 文件（大于 2KB）时按大小估算，否则按字数估算 */
export function speechMsOf(text: string, mp3Bytes?: number): number {
  if (mp3Bytes !== undefined && mp3Bytes > 2048) return Math.round(mp3Bytes / MP3_BYTES_PER_MS);
  return [...text.replace(/[\s，。！？、,.!?]/g, '')].length * MS_PER_CHAR;
}

/** 每张停留 max(4 秒, 语音 + 0.8 秒)；总长不足 30 秒时按比例拉长（取整到 100 毫秒） */
export function sceneDurations(speechMs: readonly number[]): number[] {
  const base = speechMs.map((ms) => Math.max(MIN_SCENE_MS, ms + SCENE_PAD_MS));
  const total = base.reduce((a, b) => a + b, 0);
  const scale = total > 0 && total < MIN_TOTAL_MS ? MIN_TOTAL_MS / total : 1;
  return base.map((ms) => Math.ceil((ms * scale) / 100) * 100);
}

// ---------------------------------------------------------------------------
// 生成
// ---------------------------------------------------------------------------

export interface MemoryDeps {
  store: StateStore;
  gateway: Pick<ModelGateway, 'responses'>;
  speech: Pick<SpeechService, 'synthesize'>;
  /** {根目录}/server/data/memory */
  memoryDir: string;
  logger?: Pick<Console, 'warn'>;
  realNow?: () => number;
}

/** 不能生成（没有行程卡、正在生成中），status 为 HTTP 状态码 */
export class MemoryError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'MemoryError';
    this.status = status;
  }
}

/** 正在生成的状态仓库（同一个演示状态同时只生成一段） */
const inflight = new WeakSet<StateStore>();

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 短片标题：如 爸妈北京之旅 */
export function memoryTitleOf(state: Pick<DemoState, 'request' | 'plan'>): string {
  const who = state.request ? eldersTitle(state.request.elders) : '长辈';
  return `${who}${state.plan?.destination ?? ''}之旅`;
}

async function writeNarration(deps: MemoryDeps, state: DemoState, scenes: readonly ScenePlan[]): Promise<Narration[]> {
  const logger = deps.logger ?? console;
  const input = {
    child: state.request?.childTitle ?? '女儿',
    elders: state.request ? eldersTitle(state.request.elders) : '长辈',
    destination: state.plan?.destination ?? '',
    ...(state.request?.note ? { note: state.request.note } : {}),
    count: scenes.length,
    scenes: scenes.map((s) => ({ date: s.dateLabel, place: s.place, kind: s.role })),
  };
  try {
    const res = await deps.gateway.responses(
      'dialect',
      { developer: MEMORY_DEVELOPER_PROMPT, input: JSON.stringify(input), textFormat: MEMORY_TEXT_FORMAT },
      { timeoutMs: MEMORY_MODEL_TIMEOUT_MS },
    );
    const items = parseNarration(res.outputText, scenes);
    if (items) return items;
    logger.warn(`[memory] 旁白不是约定的 JSON 或条数不对，用模板句：${res.outputText.slice(0, 80)}`);
  } catch (err) {
    logger.warn(`[memory] 旁白模型没有响应，用模板句：${errorText(err)}`);
  }
  return fallbackNarration(scenes);
}

/**
 * 生成回忆短片（POST /api/memory/generate），完成后返回 ready 的短片。
 * 没有行程卡时抛出 MemoryError(409)，正在生成时抛出 MemoryError(409)；
 * 没有可用照片或意外出错时把 state.memory 记为 failed 并抛出 MemoryError(422/500)，可以重试。
 * 模型失败用模板句，单个场景合成失败只是没有语音，都不算失败。
 */
export async function generateMemory(deps: MemoryDeps, options: { presets?: MemoryPhoto[] } = {}): Promise<MemoryReel> {
  const started = Date.now();
  const realNow = deps.realNow ?? Date.now;
  const logger = deps.logger ?? console;
  const state = deps.store.get();
  const card = state.tripCard;
  if (!card) throw new MemoryError(409, '还没有行程卡，暂时不能生成回忆短片');
  if (inflight.has(deps.store)) throw new MemoryError(409, '正在生成回忆短片，请稍等');
  inflight.add(deps.store);

  const id = `memory-${randomUUID()}`;
  const title = memoryTitleOf(state);
  const createdAt = demoNow(state.clock, realNow());
  const base: MemoryReel = { id, status: 'generating', createdAt, orderId: card.orderId, title, scenes: [], totalMs: 0 };
  /** 只改写自己这一次的短片（一键重置或重新生成后不再写入） */
  const patch = (fn: (m: MemoryReel, d: DemoState) => void) =>
    deps.store.update((d) => {
      if (d.memory?.id === id) fn(d.memory, d);
    });

  try {
    const plans = planScenes(state, options.presets ?? loadMemoryPhotos(deps.memoryDir));
    deps.store.update((d) => {
      d.memory = { ...base, progress: { stage: 'script', done: 0, total: plans.length } };
    });
    if (plans.length === 0) throw new MemoryError(422, '没有可用的行程照片，请先添加本次行程期间拍摄的照片后重试。');

    const elder = askingElder(state);
    const dialect = elder?.dialect || 'yue';
    const cantonese = isCantonese(dialect);
    const narration = await writeNarration(deps, state, plans);
    patch((m) => {
      m.progress = { stage: 'voice', done: 0, total: plans.length };
    });

    let done = 0;
    const voices = await mapWithLimit(plans, MEMORY_TTS_CONCURRENCY, async (_p, i) => {
      const text = cantonese ? narration[i]!.dialect : narration[i]!.mandarin;
      let audio: { url: string; bytes?: number } | undefined;
      try {
        const r = await deps.speech.synthesize(text, speechDialectOf(dialect));
        if (!r.handledByBrowser) {
          let bytes: number | undefined;
          try {
            bytes = r.file ? statSync(r.file).size : undefined;
          } catch {
            bytes = undefined;
          }
          audio = { url: r.url, ...(bytes !== undefined ? { bytes } : {}) };
        }
      } catch (err) {
        logger.warn(`[memory] 第 ${i + 1} 个场景的语音合成失败，播放时用浏览器朗读：${errorText(err)}`);
      }
      done += 1;
      patch((m) => {
        m.progress = { stage: 'voice', done, total: plans.length };
      });
      return { text, audio };
    });

    const durations = sceneDurations(voices.map((v) => speechMsOf(v.text, v.audio?.bytes)));
    const scenes: MemoryScene[] = plans.map((p, i) => ({
      date: p.date,
      dateLabel: p.dateLabel,
      place: p.place,
      photoUrl: p.photoUrl,
      caption: p.caption,
      dialect: cantonese ? narration[i]!.dialect : narration[i]!.mandarin,
      mandarin: narration[i]!.mandarin,
      ...(voices[i]!.audio ? { audioUrl: voices[i]!.audio!.url } : {}),
      durationMs: durations[i]!,
    }));
    const totalMs = durations.reduce((a, b) => a + b, 0);
    if (totalMs > MAX_TOTAL_MS) logger.warn(`[memory] 短片总长 ${Math.round(totalMs / 1000)} 秒，超过 60 秒目标`);
    const genMs = Date.now() - started;
    if (genMs > 60_000) logger.warn(`[memory] 生成用时 ${Math.round(genMs / 1000)} 秒，超过 60 秒目标`);

    let result: MemoryReel | undefined;
    patch((m, d) => {
      const { progress: _drop, ...rest } = m;
      const ready: MemoryReel = { ...rest, status: 'ready', scenes, totalMs, genMs };
      d.memory = ready;
      result = ready;
      const who = d.request ? eldersTitle(d.request.elders) : '长辈';
      appendTimeline(d, {
        at: demoNow(d.clock, realNow()),
        text: `已为${who}生成回忆短片（${scenes.length} 个场景，约 ${Math.round(totalMs / 1000)} 秒）`,
        source: 'demo',
      });
    });
    if (!result) throw new MemoryError(409, '演示已重置，这次生成的短片没有保存');
    return result;
  } catch (err) {
    const status = err instanceof MemoryError ? err.status : 500;
    const message = err instanceof MemoryError ? err.message : `生成回忆短片出错：${errorText(err)}`;
    if (status !== 409) {
      patch((m) => {
        m.status = 'failed';
        m.error = message;
        m.genMs = Date.now() - started;
        delete m.progress;
      });
      logger.warn(`[memory] 生成失败：${message}`);
    }
    throw err instanceof MemoryError ? err : new MemoryError(500, message);
  } finally {
    inflight.delete(deps.store);
  }
}
