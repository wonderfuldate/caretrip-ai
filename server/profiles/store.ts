// 长辈出行画像的沉淀与复用（需求 24；design.md 组件 13）：保存在 {dataDir}/profiles.json，与演示状态分开存放，一键重置不清空。
// - 同一位长辈用“姓名 + 手机号”规范化后的 key 匹配；没有手机号时只用姓名（elderKey、matchesElder）；
// - 只保存子女回答和 AI 推断的条目，出行信息表单生成的条目（id 以 form- 开头，下次填表还会再生成）不保存（toSavedItems）；
// - 下次提交出行信息时带出已保存的画像（applySavedProfiles）：条目加进画像并标记 saved，对应的“长辈:维度”记为已回答，
//   对话里加一条进度提示，请子女确认是否仍然准确。
// 读写都是同步的小文件操作，每次接口调用都从磁盘读取，删除后立即生效。
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { CARE_DIMENSIONS, type CareDimension, type DemoState, type Elder, type ProfileItem } from '../../shared/types';
import type { Logger } from '../state/store';

export const PROFILES_FILE_NAME = 'profiles.json';

export interface SavedProfileItem {
  dimension: CareDimension;
  text: string;
  source: 'answer' | 'inferred';
  savedAt: string;
}

export interface SavedElderProfile {
  /** 规范化的“姓名|手机号”（没有手机号时只有姓名） */
  key: string;
  /** 保存时的称呼，如 妈妈 */
  title: string;
  name: string;
  phone?: string;
  items: SavedProfileItem[];
  savedAt: string;
  updatedAt: string;
}

export interface SavedProfilesFile {
  version: 1;
  elders: SavedElderProfile[];
}

const SavedItemSchema = z.object({
  dimension: z.enum(CARE_DIMENSIONS),
  text: z.string().min(1),
  source: z.enum(['answer', 'inferred']),
  savedAt: z.string(),
});

const SavedFileSchema = z.object({
  version: z.literal(1),
  elders: z.array(
    z.object({
      key: z.string().min(1),
      title: z.string(),
      name: z.string(),
      phone: z.string().optional(),
      items: z.array(SavedItemSchema),
      savedAt: z.string(),
      updatedAt: z.string(),
    }),
  ),
});

export function emptyProfiles(): SavedProfilesFile {
  return { version: 1, elders: [] };
}

// ---------------------------------------------------------------------------
// key 匹配（纯函数）
// ---------------------------------------------------------------------------

/** 姓名规范化：去掉所有空白（含全角空格），英文转小写 */
export function normalizeName(name: string): string {
  return name.replace(/[\s\u3000]+/g, '').toLowerCase();
}

/** 手机号规范化：只保留数字，去掉 86 / +86 前缀 */
export function normalizePhone(phone: string | undefined): string {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits.length === 13 && digits.startsWith('86') ? digits.slice(2) : digits;
}

/** 长辈的 key：规范化的“姓名|手机号”；没有手机号时只用姓名 */
export function elderKey(elder: Pick<Elder, 'name'> & { phone?: string }): string {
  const name = normalizeName(elder.name);
  const phone = normalizePhone(elder.phone);
  return phone ? `${name}|${phone}` : name;
}

function splitKey(key: string): { name: string; phone: string } {
  const i = key.indexOf('|');
  return i < 0 ? { name: key, phone: '' } : { name: key.slice(0, i), phone: key.slice(i + 1) };
}

/** 是否同一位长辈：姓名相同，且两边都有手机号时手机号也相同（有一边没有手机号时只比姓名） */
export function sameElderKey(a: string, b: string): boolean {
  const x = splitKey(a);
  const y = splitKey(b);
  if (x.name === '' || x.name !== y.name) return false;
  return x.phone === '' || y.phone === '' || x.phone === y.phone;
}

/** 找这位长辈已保存的画像：key 完全相同的优先，其次按 sameElderKey */
export function findSavedProfile(
  saved: SavedProfilesFile,
  elder: Pick<Elder, 'name'> & { phone?: string },
): SavedElderProfile | undefined {
  const key = elderKey(elder);
  return saved.elders.find((e) => e.key === key) ?? saved.elders.find((e) => sameElderKey(e.key, key));
}

// ---------------------------------------------------------------------------
// 保存（纯函数）
// ---------------------------------------------------------------------------

/** 出行信息表单生成的条目（profileFromTripRequest，id 为 form-{elderId}-{维度}）：下次填表还会再生成，不保存 */
export function isFormGenerated(item: Pick<ProfileItem, 'id' | 'source'>): boolean {
  return item.source === 'form' && item.id.startsWith('form-');
}

/**
 * 某位长辈要保存的条目：去掉表单生成的条目；子女在画像里改过的条目（来源记为子女填写）按子女回答保存；
 * 同一维度相同文字只保留一条。
 */
export function toSavedItems(profile: readonly ProfileItem[], elderId: string, at: string): SavedProfileItem[] {
  const out: SavedProfileItem[] = [];
  for (const p of profile) {
    if (p.elderId !== elderId || isFormGenerated(p)) continue;
    const text = p.text.trim();
    if (text === '') continue;
    if (out.some((x) => x.dimension === p.dimension && x.text === text)) continue;
    out.push({ dimension: p.dimension, text, source: p.source === 'inferred' ? 'inferred' : 'answer', savedAt: at });
  }
  return out;
}

export interface UpsertResult {
  file: SavedProfilesFile;
  /** 保存或覆盖了的长辈画像 */
  saved: SavedElderProfile[];
  /** 没有可保存条目（只有表单信息）的长辈称呼 */
  empty: string[];
}

/** 把这些长辈当前的画像保存到文件（不修改输入）：同一位长辈已有画像时整体覆盖条目，保留首次保存时间 */
export function upsertSavedProfiles(
  file: SavedProfilesFile,
  elders: readonly Elder[],
  profile: readonly ProfileItem[],
  at: string,
): UpsertResult {
  const next: SavedProfilesFile = { version: 1, elders: file.elders.map((e) => ({ ...e, items: [...e.items] })) };
  const saved: SavedElderProfile[] = [];
  const empty: string[] = [];
  for (const elder of elders) {
    const items = toSavedItems(profile, elder.id, at);
    if (items.length === 0) {
      empty.push(elder.title);
      continue;
    }
    const key = elderKey(elder);
    const phone = normalizePhone(elder.phone);
    const i = next.elders.findIndex((e) => e.key === key || sameElderKey(e.key, key));
    const entry: SavedElderProfile = {
      key,
      title: elder.title,
      name: elder.name,
      ...(phone ? { phone } : {}),
      items,
      savedAt: i >= 0 ? next.elders[i]!.savedAt : at,
      updatedAt: at,
    };
    if (i >= 0) next.elders[i] = entry;
    else next.elders.push(entry);
    saved.push(entry);
  }
  return { file: next, saved, empty };
}

// ---------------------------------------------------------------------------
// 复用（纯函数）
// ---------------------------------------------------------------------------

export interface AppliedProfile {
  elderId: string;
  title: string;
  key: string;
  count: number;
}

/**
 * 提交出行信息后带出已保存的画像（在 store.update 的 draft 上修改，draft.request 已写入）：
 * - 每位出行长辈按 key 找已保存的画像，条目加进 draft.profile（保留原来源，标记 saved；同一维度相同文字已有时跳过）；
 * - 对应的 elderId:dimension 记为已回答，filterCareQuestions 不再追问这些维度；
 * - 带出了条目时在对话里加一条进度提示，请子女确认是否仍然准确。
 */
export function applySavedProfiles(draft: DemoState, saved: SavedProfilesFile, options: { at: string }): AppliedProfile[] {
  const elders = draft.request?.elders ?? [];
  const applied: AppliedProfile[] = [];
  for (const elder of elders) {
    const entry = findSavedProfile(saved, elder);
    if (!entry || entry.items.length === 0) continue;
    let count = 0;
    entry.items.forEach((item, i) => {
      const key = `${elder.id}:${item.dimension}`;
      if (!draft.careAsked.answered.includes(key)) draft.careAsked.answered.push(key);
      draft.careAsked.skipped = draft.careAsked.skipped.filter((k) => k !== key);
      if (draft.profile.some((p) => p.elderId === elder.id && p.dimension === item.dimension && p.text === item.text)) return;
      draft.profile.push({
        id: `saved-${elder.id}-${i + 1}`,
        elderId: elder.id,
        dimension: item.dimension,
        text: item.text,
        source: item.source,
        saved: true,
      });
      count += 1;
    });
    if (count > 0) applied.push({ elderId: elder.id, title: elder.title, key: entry.key, count });
  }
  if (applied.length > 0) {
    const total = applied.reduce((n, a) => n + a.count, 0);
    draft.chat.push({
      role: 'progress',
      text: `已带出${applied.map((a) => a.title).join('、')}上次的出行画像（${total} 条），请确认是否仍然准确`,
      at: options.at,
    });
  }
  return applied;
}

// ---------------------------------------------------------------------------
// 文件读写
// ---------------------------------------------------------------------------

export function profilesFileOf(dataDir: string): string {
  return join(dataDir, PROFILES_FILE_NAME);
}

/** 读取已保存的画像；文件不存在时为空；内容损坏时记录警告并按空处理（下次保存会覆盖） */
export function loadSavedProfiles(dataDir: string, logger: Pick<Logger, 'warn'> = console): SavedProfilesFile {
  const file = profilesFileOf(dataDir);
  if (!existsSync(file)) return emptyProfiles();
  try {
    const json: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return SavedFileSchema.parse(json) as SavedProfilesFile;
  } catch (err) {
    logger.warn(`[xiaoxing] 已保存的画像文件无法读取（${file}），按空处理：${(err as Error).message}`);
    return emptyProfiles();
  }
}

/** 写入已保存的画像：先写临时文件再改名 */
export function writeSavedProfiles(dataDir: string, data: SavedProfilesFile): void {
  const file = profilesFileOf(dataDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
