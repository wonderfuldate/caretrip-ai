// 拍照问路 PhotoGuide（design.md 组件 13；需求 22.1～22.3；任务 13.1）。
// - 长辈拍或选一张指示牌照片（前端缩到 1280 像素以内的 JPEG），或演示控制条点一张预置照片（server/data/photos/photos.json）。
// - vision 模型（Responses API 图片输入）先读出牌子上的文字，再结合此刻的场景（helpSceneOf：车站或机场的出发或到达、
//   景点）、当前陪行步骤、接站人，以及这个车站、机场或景点的数据（出口、接站点、电梯、检票口、入口、代步设施），
//   告诉长辈往哪走：{ signText, matched, directionMandarin, directionDialect }（json_schema 结构化输出，zod 校验）。
//   预置照片把 photos.json 里的牌子文字作为参考放进 user 消息，提高演示的稳定性。
// - matched 为 false、输出解析不了、模型出错或超时：固定回答“看不清楚”，引导长辈点“求助”问工作人员（需求 22.3）。
// - 回答合成方言语音（失败时只返回文字），写入 state.lastPhotoAnswer 和 state.photos，时间线记“{称呼}拍照问路：…”。
//   演示控制条触发时，长辈端据 lastPhotoAnswer 整屏显示同一个回答。
// - 长辈拍的照片存为 {dataDir}/media/photo-{随机编号}.{扩展名}，一键重置时随 media 目录清空；预置照片地址为 /photos/{文件名}。
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { z } from 'zod';
import { demoNow } from '../../shared/clock';
import { dateOf } from '../../shared/time';
import type { DemoState, PhotoAnswer, PhotoAskResponse, PhotoPreset, PhotoPresetsResponse, PhotoRecord } from '../../shared/types';
import type { InputContentPart, JsonSchemaFormat, ModelGateway } from '../ai';
import type { Attraction, Dataset, Station } from '../dataset';
import { appendTimeline } from '../demo/timeline';
import { MEDIA_URL_PREFIX } from '../http/static';
import type { SpeechService } from '../speech';
import type { StateStore } from '../state/store';
import { isCantonese, speechDialectOf } from '../tripcard/dialect';
import { buildHelpContext, helpSceneOf, type HelpSceneInfo } from './help';
import { askingElder } from './qa';

/** 预置照片清单的文件名（在 server/data/photos/ 下） */
export const PHOTO_PRESETS_FILE = 'photos.json';
/** 预置照片的地址前缀 */
export const PHOTO_URL_PREFIX = '/photos/';
/** 上传照片的大小上限（前端会先缩小，正常只有几百 KB） */
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
/** vision 模型的超时：目标 8 秒内回答（需求 22.1），留一些余量，超时后按“看不清楚”回答 */
export const PHOTO_MODEL_TIMEOUT_MS = 15_000;
/** 方言回答的字数上限（提示词里的要求） */
export const PHOTO_DIRECTION_MAX_CHARS = 50;

/** 照片文件名：字母数字开头，只含字母数字、点和连字符，扩展名为 jpg、jpeg、png、webp */
const PHOTO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}\.(jpe?g|png|webp)$/i;

export function isSafePhotoName(name: string): boolean {
  return PHOTO_NAME_RE.test(name) && !name.includes('..');
}

interface ImageFormat {
  ext: string;
  /** 文件头是否符合这种格式 */
  sniff: (b: Uint8Array) => boolean;
}

const ascii = (b: Uint8Array, offset: number, text: string) =>
  b.length >= offset + text.length && [...text].every((c, i) => b[offset + i] === c.charCodeAt(0));

/** 接受的照片类型 */
export const PHOTO_TYPES = {
  'image/jpeg': { ext: '.jpg', sniff: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/png': { ext: '.png', sniff: (b) => b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 'PNG') },
  'image/webp': { ext: '.webp', sniff: (b) => ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP') },
} satisfies Record<string, ImageFormat>;

export type PhotoMediaType = keyof typeof PHOTO_TYPES;

export function isPhotoMediaType(type: string): type is PhotoMediaType {
  return Object.hasOwn(PHOTO_TYPES, type);
}

const MIME_BY_EXT: Record<string, PhotoMediaType> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

/** 拍照问路用到的数据集查询 */
export type PhotoDataset = Pick<Dataset, 'getStation' | 'getAttraction'>;

export interface PhotoDeps {
  store: StateStore;
  dataset: PhotoDataset;
  /** 只用到 responses（测试时可以换成假网关） */
  gateway: Pick<ModelGateway, 'responses'>;
  speech: Pick<SpeechService, 'synthesize'>;
  /** {dataDir}/media：保存长辈拍的照片 */
  mediaDir: string;
  /** {根目录}/server/data/photos：预置照片和 photos.json */
  photosDir: string;
  logger?: Pick<Console, 'warn'>;
  /** 真实时间（毫秒），默认 Date.now；演示时间由状态中的演示时钟换算 */
  realNow?: () => number;
}

/** 一次拍照问路：演示控制条的预置照片，或长辈上传的照片字节 */
export type PhotoInput = { kind: 'preset'; presetId: string } | { kind: 'upload'; image: Uint8Array; mediaType: PhotoMediaType };

/** 不能处理的请求（没有行程卡、预置照片不存在、图片内容不对），status 为 HTTP 状态码 */
export class PhotoError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'PhotoError';
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// 预置照片
// ---------------------------------------------------------------------------

const PhotoPresetSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  file: z.string().refine(isSafePhotoName, '文件名不合法'),
  title: z.string().min(1),
  scene: z.enum(['rail', 'airport', 'attraction']),
  stationId: z.string().min(1).optional(),
  attractionId: z.string().min(1).optional(),
  legDirection: z.enum(['outbound', 'return']).optional(),
  /** 牌子上的文字（人工核对），作为提示交给模型 */
  signText: z.string().min(1),
  /** Wikimedia Commons 文件页 */
  source: z.string().url(),
  author: z.string().min(1),
  license: z.string().min(1),
  licenseUrl: z.string().url(),
});

export type PhotoPresetEntry = z.infer<typeof PhotoPresetSchema>;

/** 读取预置照片清单：photos.json 不存在时为空，内容不合法时抛错；图片文件不存在的条目跳过 */
export function loadPhotoPresets(photosDir: string): PhotoPresetEntry[] {
  const file = join(photosDir, PHOTO_PRESETS_FILE);
  if (!existsSync(file)) return [];
  const list = z.array(PhotoPresetSchema).parse(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
  return list.filter((p) => existsSync(join(photosDir, p.file)));
}

/** GET /api/elder/photo/presets：演示控制条显示的预置照片（不依赖行程卡） */
export function photoPresets(photosDir: string): PhotoPresetsResponse {
  const presets: PhotoPreset[] = loadPhotoPresets(photosDir).map((p) => ({
    id: p.id,
    title: p.title,
    url: `${PHOTO_URL_PREFIX}${p.file}`,
    scene: p.scene,
  }));
  return { ok: true, presets };
}

// ---------------------------------------------------------------------------
// 方言短句
// ---------------------------------------------------------------------------

/** 看不清楚时的固定回答（需求 22.3） */
export const PHOTO_UNCLEAR = {
  yue: '睇唔清楚，你可以点“求助”问工作人员。',
  mandarin: '看不清楚，您可以点“求助”问工作人员。',
} as const;

// ---------------------------------------------------------------------------
// 交给模型的资料
// ---------------------------------------------------------------------------

type PhotoStateView = Pick<DemoState, 'request' | 'plan' | 'tripCard'>;

function stationFacts(s: Station): string {
  const rail = s.kind === 'rail';
  const ps = s.priorityService;
  return (
    `- ${s.name}（${rail ? '高铁站' : '机场'}）：` +
    [
      `${rail ? '出站' : '到达层'}：${s.exit}`,
      `接站点：${s.pickupPoints.map((p) => `${p.name}（${p.location}）`).join('、')}`,
      `${rail ? '进站' : '出发层'}：${s.entrance}`,
      `${rail ? '候车' : '值机'}：${s.waitingArea}`,
      `${rail ? '检票口' : '登机口'}：${s.gates}`,
      `电梯：${s.elevators}`,
      `无障碍通道：${s.accessibleRoute}`,
      `卫生间：${s.toilets}`,
      `${ps.name}：${ps.location}`,
    ].join('；')
  );
}

function attractionFacts(a: Attraction): string {
  const aids = a.mobilityAids.map((m) => `${m.name}（${m.note}）`).join('、');
  return (
    `- ${a.name}（景点）：` +
    [
      `入口：${a.entrance}`,
      `入园：${a.entryMethod}`,
      aids && `代步：${aids}`,
      `少台阶路线：${a.accessibleRoute}`,
      `卫生间：${a.toilets}`,
      `休息：${a.restPoints}`,
    ]
      .filter((x) => x !== '')
      .join('；')
  );
}

/** 此刻场景所在的车站或机场编号：到达时取到达站，其余取出发站 */
function sceneStationId(state: PhotoStateView, info: HelpSceneInfo): string | undefined {
  if (info.legIndex === undefined || (info.scene !== 'rail' && info.scene !== 'airport')) return undefined;
  const leg = state.tripCard?.legs[info.legIndex];
  const legPlan = leg ? state.plan?.legs.find((l) => l.id === leg.legId) : undefined;
  return info.phase === 'arrive' ? legPlan?.toId : legPlan?.fromId;
}

/**
 * 交给 vision 模型的资料：
 * 【当前情况】时间、长辈、所在场景、这段大交通、当前陪行步骤、接站、酒店和景点（复用求助卡的 buildHelpContext），
 * 以及在这个车站或机场预订的服务；
 * 【车站、机场和景点资料】此刻所在的车站或机场（到达时是到达站）、正在游玩或要去的景点，
 * 预置照片的拍摄地点和此刻场景不同时也带上它的资料。
 */
export function buildPhotoContext(
  state: PhotoStateView,
  dataset: PhotoDataset,
  now: string,
  preset?: Pick<PhotoPresetEntry, 'stationId' | 'attractionId'>,
): string {
  const info = helpSceneOf(state, now);
  const lines = ['【当前情况】', buildHelpContext(state, now, info)];
  const leg = info.legIndex !== undefined ? state.tripCard?.legs[info.legIndex] : undefined;
  const step = leg && leg.current < leg.steps.length ? leg.steps[leg.current] : undefined;
  if (leg && step) lines.push(`- 当前陪行步骤：第 ${leg.current + 1} 步“${step.title}”：${step.mandarin}`);

  const stationIds: string[] = [];
  const attractionIds: string[] = [];
  const sceneStation = sceneStationId(state, info);
  if (sceneStation) stationIds.push(sceneStation);
  if (info.attraction?.attractionId && (info.scene === 'attraction' || info.scene === 'hotel')) attractionIds.push(info.attraction.attractionId);
  if (preset?.stationId && !stationIds.includes(preset.stationId)) stationIds.push(preset.stationId);
  if (preset?.attractionId && !attractionIds.includes(preset.attractionId)) attractionIds.push(preset.attractionId);

  const services = (state.plan?.services ?? []).filter((s) => stationIds.includes(s.stationId));
  if (services.length > 0) lines.push(`- 预订的服务：${services.map((s) => `${s.name}（${s.meetPoint}）`).join('、')}`);

  const facts = [
    ...stationIds.flatMap((id) => {
      const s = dataset.getStation(id);
      return s ? [stationFacts(s)] : [];
    }),
    ...attractionIds.flatMap((id) => {
      const a = dataset.getAttraction(id);
      return a ? [attractionFacts(a)] : [];
    }),
  ];
  if (facts.length > 0) lines.push('', '【车站、机场和景点资料】', ...facts);
  return lines.join('\n');
}

/** vision 的规则（developer 消息的前半部分，后面接资料） */
export function photoRules(elderTitle: string, dialect: string): string {
  const t = elderTitle;
  const yue = isCantonese(dialect);
  const lang = yue ? '广州话（粤语）' : '普通话';
  const style = yue
    ? `5. directionDialect 用地道的广州话口语，全部用简体字（嘅、啲、咗、喺、冇、揾、俾、系），不要用繁体字；不超过 ${PHOTO_DIRECTION_MAX_CHARS} 个字，最多 2 句，先讲往哪边走，再讲去做什么。`
    : `5. directionDialect 用简单、亲切的普通话口语，和 directionMandarin 写成一样；不超过 ${PHOTO_DIRECTION_MAX_CHARS} 个字，最多 2 句，先讲往哪边走，再讲去做什么。`;
  const example = yue
    ? '{"signText":"↑ 出口；→ 卫生间","matched":true,"directionMandarin":"往前直走就是出口。","directionDialect":"向前一直行就系出口。"}'
    : '{"signText":"↑ 出口；→ 卫生间","matched":true,"directionMandarin":"往前直走就是出口。","directionDialect":"往前直走就是出口。"}';
  return [
    `你是“孝行”App 里陪长辈出行的助手。${t}看不懂指示牌，刚用手机拍了一张指示牌照片，想知道往哪走。${t}讲${lang}，看字吃力。你的回答会用${lang}语音读给${t}听，也会用大字显示在手机上。`,
    '规则：',
    '1. 只依据照片和下面的【当前情况】【车站、机场和景点资料】回答。照片上和资料里都没有的出口、楼层、方向、距离和时间，一律不要编。',
    '2. 先读出牌子上的中文文字，signText 只抄和要去的地方有关的 1～3 项，连同箭头方向（如“← 故宫检票处”），多项用“；”隔开，不超过 30 个字。',
    `3. 结合所在场景和当前陪行步骤，判断${t}现在要去哪里（如出站后找接站的人、去登机口、进景区检票），再看牌子上哪一项通往那里、箭头指向哪边，告诉${t}往哪走。牌子上没有要去的地方时，讲牌子上最相关的一项怎么走，或者请${t}跟着某个指示继续走。`,
    '4. 照片看不清、不是指示牌，或者牌子上的内容和这次出行对不上时，matched 为 false（看不清时 signText 为空字符串）；能给出方向时 matched 为 true。',
    style,
    '6. 地名、出口编号、楼层（如 4F、B2）、候机区字母、车次和航班号照抄牌子或资料，阿拉伯数字不要改成中文。不要客套话，不要括号说明和表情符号。',
    '7. directionMandarin 是 directionDialect 的普通话对照，意思完全相同，给子女看。',
    '8. 只输出 JSON：{"signText": "…", "matched": true 或 false, "directionMandarin": "…", "directionDialect": "…"}。',
    '示例：',
    example,
  ].join('\n');
}

/** vision 的 developer 消息：规则加资料 */
export function buildPhotoDeveloper(
  state: PhotoStateView,
  dataset: PhotoDataset,
  now: string,
  preset?: Pick<PhotoPresetEntry, 'stationId' | 'attractionId'>,
): string {
  const elder = askingElder(state);
  const rules = photoRules(elder?.title.trim() || '长辈', elder?.dialect || 'yue');
  return `${rules}\n\n${buildPhotoContext(state, dataset, now, preset)}`;
}

/** vision 的 user 消息内容：说明文字（预置照片带上牌子文字作参考）和照片 */
export function photoUserContent(elderTitle: string, imageDataUrl: string, signHint?: string): InputContentPart[] {
  const text = [`这是${elderTitle}刚拍的指示牌照片，请告诉${elderTitle}往哪走。`];
  if (signHint) text.push(`参考：牌子上的文字可能是：${signHint}`);
  return [
    { type: 'input_text', text: text.join('\n') },
    // 预置照片有文字参考，用 low 更快；长辈拍的照片用 auto 让模型看清小字
    { type: 'input_image', image_url: imageDataUrl, detail: signHint ? 'low' : 'auto' },
  ];
}

// ---------------------------------------------------------------------------
// 模型输出
// ---------------------------------------------------------------------------

export const PHOTO_TEXT_FORMAT: JsonSchemaFormat = {
  type: 'json_schema',
  name: 'photo_direction',
  schema: {
    type: 'object',
    properties: {
      signText: { type: 'string', description: '牌子上的中文文字和箭头方向，看不清时为空字符串' },
      matched: { type: 'boolean', description: '能结合资料告诉长辈往哪走时为 true；看不清或对不上时为 false' },
      directionMandarin: { type: 'string', description: 'directionDialect 的普通话对照，给子女看' },
      directionDialect: { type: 'string', description: '用长辈方言口语告诉长辈往哪走，用于播报和大字显示' },
    },
    required: ['signText', 'matched', 'directionMandarin', 'directionDialect'],
    additionalProperties: false,
  },
};

const PhotoOutputSchema = z.object({
  signText: z.string().default(''),
  matched: z.boolean(),
  directionMandarin: z.string().default(''),
  directionDialect: z.string().default(''),
});

export interface PhotoDirection {
  matched: boolean;
  signText?: string;
  dialect: string;
  mandarin: string;
  /** 模型输出是不是约定的 JSON */
  parsed: boolean;
}

/** 从模型输出中取出 JSON（容忍 ```json 代码块和前后多余的文字）；不是合法 JSON 或字段不对时返回 undefined */
export function parsePhotoJson(outputText: string): z.infer<typeof PhotoOutputSchema> | undefined {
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
  const parsed = PhotoOutputSchema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

/** 看不清楚的固定回答 */
export function unclearDirection(dialect: string, signText?: string, parsed = true): PhotoDirection {
  return {
    matched: false,
    ...(signText ? { signText } : {}),
    dialect: isCantonese(dialect) ? PHOTO_UNCLEAR.yue : PHOTO_UNCLEAR.mandarin,
    mandarin: PHOTO_UNCLEAR.mandarin,
    parsed,
  };
}

/**
 * 整理模型的回答：matched 为 false、解析不了或没有方向时，用“看不清楚”的固定回答（需求 22.3）；
 * 普通话对照为空时用方言回答代替；长辈不讲粤语时方言回答就是普通话。
 */
export function interpretPhotoOutput(outputText: string, dialect: string): PhotoDirection {
  const json = parsePhotoJson(outputText);
  if (!json) return unclearDirection(dialect, undefined, false);
  const signText = json.signText.trim() || undefined;
  const mandarin = json.directionMandarin.trim();
  const said = isCantonese(dialect) ? json.directionDialect.trim() : mandarin || json.directionDialect.trim();
  if (!json.matched || said === '') return unclearDirection(dialect, signText);
  return { matched: true, ...(signText ? { signText } : {}), dialect: said, mandarin: mandarin || said, parsed: true };
}

// ---------------------------------------------------------------------------
// askPhoto
// ---------------------------------------------------------------------------

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 合成一句话；合成失败或由浏览器朗读时返回 undefined，不抛出 */
async function synthesize(deps: PhotoDeps, text: string, dialect: string): Promise<string | undefined> {
  try {
    const r = await deps.speech.synthesize(text, speechDialectOf(dialect));
    return r.handledByBrowser ? undefined : r.url;
  } catch (err) {
    (deps.logger ?? console).warn(`[photo] 语音合成失败，只返回文字：${errorText(err)}`);
    return undefined;
  }
}

interface LoadedPhoto {
  bytes: Uint8Array;
  mediaType: PhotoMediaType;
  url: string;
  preset?: PhotoPresetEntry;
}

/** 预置照片：读出图片；长辈拍的照片：核对文件头后存进 media 目录 */
async function loadPhoto(deps: PhotoDeps, input: PhotoInput): Promise<LoadedPhoto> {
  if (input.kind === 'preset') {
    const preset = loadPhotoPresets(deps.photosDir).find((p) => p.id === input.presetId);
    if (!preset) throw new PhotoError(404, '没有这张预置照片');
    const mediaType = MIME_BY_EXT[extname(preset.file).toLowerCase()] ?? 'image/jpeg';
    const bytes = new Uint8Array(await readFile(join(deps.photosDir, preset.file)));
    return { bytes, mediaType, url: `${PHOTO_URL_PREFIX}${preset.file}`, preset };
  }
  const format = PHOTO_TYPES[input.mediaType];
  if (input.image.length === 0) throw new PhotoError(400, '照片是空的，请重新拍一张');
  if (!format.sniff(input.image)) throw new PhotoError(415, `照片内容与类型 ${input.mediaType} 不符`);
  const name = `photo-${randomUUID()}${format.ext}`;
  await mkdir(deps.mediaDir, { recursive: true });
  await writeFile(join(deps.mediaDir, name), input.image, { flag: 'wx' });
  return { bytes: input.image, mediaType: input.mediaType, url: `${MEDIA_URL_PREFIX}${name}` };
}

/**
 * 拍照问路（POST /api/elder/photo）：识别指示牌，结合当前场景和车站、机场、景点数据，用方言告诉长辈往哪走。
 * 没有行程卡时抛出 PhotoError(409)，预置照片不存在时抛出 PhotoError(404)，图片内容与类型不符时抛出 PhotoError(415)；
 * 模型和合成出错都不抛出：模型出错时回答“看不清楚”，合成失败时只返回文字。
 */
export async function askPhoto(deps: PhotoDeps, input: PhotoInput): Promise<PhotoAskResponse> {
  const started = Date.now();
  const logger = deps.logger ?? console;
  const realNow = deps.realNow ?? Date.now;
  const state = deps.store.get();
  const card = state.tripCard;
  if (!card) throw new PhotoError(409, '还没有收到行程卡，暂时不能拍照问路');

  const photo = await loadPhoto(deps, input);
  const now = demoNow(state.clock, realNow());
  const elder = askingElder(state);
  const elderTitle = elder?.title.trim() || '长辈';
  const dialect = elder?.dialect || 'yue';

  let direction: PhotoDirection;
  try {
    const dataUrl = `data:${photo.mediaType};base64,${Buffer.from(photo.bytes).toString('base64')}`;
    const res = await deps.gateway.responses(
      'vision',
      {
        developer: buildPhotoDeveloper(state, deps.dataset, now, photo.preset),
        input: [{ role: 'user', content: photoUserContent(elderTitle, dataUrl, photo.preset?.signText) }],
        textFormat: PHOTO_TEXT_FORMAT,
      },
      { timeoutMs: PHOTO_MODEL_TIMEOUT_MS },
    );
    direction = interpretPhotoOutput(res.outputText, dialect);
    if (!direction.parsed) logger.warn(`[photo] 模型输出不是约定的 JSON，按看不清楚处理：${res.outputText.slice(0, 80)}`);
  } catch (err) {
    logger.warn(`[photo] 模型没有响应，按看不清楚处理：${errorText(err)}`);
    direction = unclearDirection(dialect);
  }

  const audioUrl = await synthesize(deps, direction.dialect, dialect);
  const at = demoNow(deps.store.get().clock, realNow());
  const record: PhotoRecord = {
    id: `photo-${randomUUID()}`,
    url: photo.url,
    at,
    date: dateOf(at),
    ...(photo.preset ? { presetId: photo.preset.id, title: photo.preset.title } : {}),
  };
  const answer: PhotoAnswer = {
    id: `photo-answer-${randomUUID()}`,
    at,
    orderId: card.orderId,
    realAt: realNow(),
    photoUrl: photo.url,
    matched: direction.matched,
    dialect: direction.dialect,
    mandarin: direction.mandarin,
    ...(audioUrl ? { audioUrl } : {}),
    ...(direction.signText ? { signText: direction.signText } : {}),
    ...(photo.preset ? { presetId: photo.preset.id, title: photo.preset.title } : {}),
  };

  // 行程卡已经换了（如识别期间一键重置）时不写状态
  deps.store.update((d) => {
    if (d.tripCard?.orderId !== card.orderId) return;
    d.photos = [...(d.photos ?? []), record];
    d.lastPhotoAnswer = answer;
    appendTimeline(d, { at, text: `${elderTitle}拍照问路：${direction.signText ?? '没认出牌子'} → ${direction.mandarin}`, source: 'elder' });
  });

  return { ok: true, ...answer, ms: Date.now() - started };
}
