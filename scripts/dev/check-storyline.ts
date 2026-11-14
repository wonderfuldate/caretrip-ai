// 开发脚本（不纳入 vitest）：用真实模型和真实语音，在进程内按演示主线跑一遍后端接口（任务 7 检查点第 2 步）。
// 运行：npx tsx scripts/dev/check-storyline.ts
//
// 步骤与 server/storyline.test.ts 相同：填示例信息 → 规划 → 关怀追问 → 升旗/降旗 → 酒店便宜一点 → 支付（等方言和语音）→
// 送出文字留言 → 打开、不共享位置 → 前一天提醒 → 出门提醒和陪行 → 晚点 30 分钟、推后接站 → 车上问答 →
// 快到站提醒、出站 → 求助卡和工作人员回答 → 会合、入住 → 游玩日。
//
// 目录：
// - 演示状态：脚本自建 StateStore，快照写到临时目录（结束时删除），不读写项目的 data/state.json；
// - 方言改写缓存 {dataDir}/dialect-cache.json 和语音缓存 {dataDir}/tts-cache/ 都由 config.dataDir 决定，
//   脚本用 loadConfig() 的 dataDir（即项目的 data 目录），与演示服务相同：演示时同样的文字直接命中缓存。
//   createApp 还会建 data/media（空目录，无害）。
// 调度器不启动：提醒到点用“倍速 600 跑一小会儿再暂停 + 手动 tick”（与 storyline.test.ts 相同）。
// 每一步打印耗时和关键输出；单步失败记下来继续；最后打印汇总。总超时 15 分钟，结束时 process.exit。不打印密钥。
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { demoNow } from '../../shared/clock';
import { selectNowCard } from '../../shared/now-card';
import { addMinutes } from '../../shared/time';
import type { CareDimension, CareQuestion, DemoState, Plan, Reminder, TripCard } from '../../shared/types';
import { CARE_DIMENSION_NAMES } from '../../shared/types';
import type { ModelCallLog } from '../../server/ai';
import { createApp, loadAppDataset, type SpeechCallLog } from '../../server/app';
import { loadConfig } from '../../server/config';
import { demoStartOf } from '../../server/demo/scheduler';
import { createInitialState, StateStore, type Logger } from '../../server/state/store';
import { spokenEntries } from '../../server/tripcard/pipeline';

type AnyObj = Record<string, any>;

const TOTAL_LIMIT_MS = 15 * 60_000;
const TURN_WAIT_MS = 150_000;
const CARD_WAIT_MS = 7 * 60_000;
const SPEAK_WAIT_MS = 60_000;
/** 规划耗时目标：初版 20 秒、修改 15 秒（只记录） */
const EXPECT_INITIAL_MS = 20_000;
const EXPECT_EDIT_MS = 15_000;
const BUDGET = 8000;

const startedAt = Date.now();
const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 常见的繁体字（简体中不用）：出现就说明改写没按要求用简体 */
const TRADITIONAL =
  '們個這點時車門開會號機場證藥媽記帶飯鐘邊對說話過還應從經準備實讓給與樓層處進檢頭買賣錢熱雙舊歲間東樂來後裡麼為國語請問電鐵務員醫廳館園遊覽觀氣溫風雲陽陰張長連達遠運動緊護輪導飲貨幣價區碼見聽講學識寫讀閱視聲響裝換轉據隨約訂購單龍鳳廟寶貴節慶燈關閉啟歡謝係搵諗幾覺嗎衛廁盡飛靜鬆兩';

// ---------------------------------------------------------------------------
// 进程内的真实服务
// ---------------------------------------------------------------------------

const logger: Logger = {
  log: () => {},
  warn: (...a: unknown[]) => console.log(`  [${elapsed()}][warn]`, ...a),
  error: (...a: unknown[]) => console.log(`  [${elapsed()}][error]`, ...a),
};

const loaded = loadConfig();
const tmp = mkdtempSync(join(tmpdir(), 'xiaoxing-check-story-'));
const ds = loadAppDataset(loaded.app);
const story = ds.getDemoStory();
const baseDemo = demoStartOf(ds);
/** 首次启动的状态：演示时钟停在“下单时”（倍速 0，时间只由跳转和短暂倍速推进） */
const initialState = (): DemoState => {
  const s = createInitialState({ baseDemo });
  s.clock.speed = 0;
  return s;
};
const store = new StateStore({ state: initialState(), createInitial: initialState, file: join(tmp, 'state.json'), logger });
const app = createApp({ loaded, dataset: ds, store, logger, scheduler: false });
const { gateway, speech } = app.ctx;
const server = createServer(app.handler);
let base = '';

// ---------------------------------------------------------------------------
// 记录
// ---------------------------------------------------------------------------

interface StepRecord {
  name: string;
  ok: boolean;
  ms: number;
  error?: string;
  /** 检查不符的项目 */
  issues: string[];
}
const records: StepRecord[] = [];
let current: StepRecord | undefined;
/** 每轮规划：名称、耗时、目标、结果 */
const turns: { name: string; ms: number; expectMs: number; status: string; calls: number[] }[] = [];

const modelCalls = new Map<string, ModelCallLog>();
const speechCalls = new Map<string, SpeechCallLog>();
let stepModelIds = new Set<string>();
let stepSpeechIds = new Set<string>();

/** 收集新的模型调用和语音调用（调用记录只保留最近 50 条，等待时也要经常收集） */
function collectCalls(): void {
  for (const c of gateway.getCalls()) {
    if (!modelCalls.has(c.id)) {
      modelCalls.set(c.id, c);
      stepModelIds.add(c.id);
    }
  }
  for (const c of app.ctx.speechCalls()) {
    if (!speechCalls.has(c.id)) {
      speechCalls.set(c.id, c);
      stepSpeechIds.add(c.id);
    }
  }
}

function check(ok: boolean, what: string, detail?: string): boolean {
  console.log(`  ${ok ? '✓' : '✗'} ${what}${!ok && detail ? `（${detail}）` : ''}`);
  if (!ok) current?.issues.push(what);
  return ok;
}

const show = (label: string, text: string | undefined) => {
  const lines = String(text ?? '（无）').split('\n');
  console.log(`  ${label}：${lines[0]}`);
  for (const l of lines.slice(1)) console.log(`  ${' '.repeat(label.length * 2)}  ${l}`);
};

async function step(name: string, fn: () => Promise<void>): Promise<boolean> {
  console.log(`\n==================== ${name} ====================`);
  const r: StepRecord = { name, ok: false, ms: 0, issues: [] };
  records.push(r);
  current = r;
  collectCalls();
  stepModelIds = new Set();
  stepSpeechIds = new Set();
  const t0 = Date.now();
  try {
    await fn();
    r.ok = true;
  } catch (err) {
    r.error = (err as Error).message ?? String(err);
    console.log(`  ✗ 失败：${r.error}`);
  }
  r.ms = Date.now() - t0;
  collectCalls();
  const calls = [...stepModelIds].map((id) => modelCalls.get(id)!).filter(Boolean);
  if (calls.length > 0) {
    const byFeature = new Map<string, ModelCallLog[]>();
    for (const c of calls) byFeature.set(c.feature, [...(byFeature.get(c.feature) ?? []), c]);
    for (const [f, cs] of byFeature) {
      const failed = cs.filter((c) => !c.ok);
      console.log(
        `  模型调用 ${f} × ${cs.length}：[${cs.map((c) => (c.ms / 1000).toFixed(1)).join(', ')}]s` +
          `${failed.length ? `，失败 ${failed.length} 次：${failed.map((c) => c.error).join('；')}` : ''}`,
      );
    }
  }
  const sc = [...stepSpeechIds].map((id) => speechCalls.get(id)!).filter(Boolean);
  if (sc.length > 0) {
    const failed = sc.filter((c) => !c.ok);
    const avg = sc.reduce((n, c) => n + c.ms, 0) / sc.length;
    console.log(
      `  语音调用 × ${sc.length}（平均 ${Math.round(avg)}ms）${failed.length ? `，失败 ${failed.length} 次：${failed[0]!.error}` : ''}`,
    );
  }
  console.log(`  —— ${r.ok ? '完成' : '失败'}，耗时 ${r.ms} ms${r.issues.length ? `，检查不符 ${r.issues.length} 项` : ''}`);
  return r.ok;
}

// ---------------------------------------------------------------------------
// 接口调用
// ---------------------------------------------------------------------------

async function api(method: string, path: string, body?: unknown, statuses: number[] = [200]): Promise<AnyObj> {
  const res = await fetch(`${base}${path}`, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: AnyObj;
  try {
    json = JSON.parse(text) as AnyObj;
  } catch {
    json = { raw: text };
  }
  if (!statuses.includes(res.status)) throw new Error(`${method} ${path} 返回 ${res.status}：${text.slice(0, 600)}`);
  return json;
}

const nowOf = (s: DemoState) => demoNow(s.clock, Date.now());
const hm = (iso: string | undefined) => (iso ? iso.slice(5, 16).replace('T', ' ') : '—');
const len = (s: string | undefined) => [...(s ?? '')].length;

async function waitFor(what: string, cond: () => boolean, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`等待超时（${Math.round(ms / 1000)}s）：${what}`);
    collectCalls();
    await sleep(200);
  }
}

async function jumpPreset(key: string): Promise<string> {
  const presets = (await api('GET', '/api/demo/presets')).presets as { key: string; at: string }[];
  const preset = presets.find((p) => p.key === key);
  if (!preset) throw new Error(`没有预设时间点 ${key}：${presets.map((p) => p.key).join('、')}`);
  const r = await api('POST', '/api/demo/clock', { action: 'jump', preset: key });
  console.log(`  跳到「${key}」${hm(r.demoNow)}`);
  return r.demoNow as string;
}

async function jumpAt(at: string): Promise<void> {
  const r = await api('POST', '/api/demo/clock', { action: 'jump', at });
  console.log(`  跳到 ${hm(r.demoNow)}`);
}

/** 让演示时钟往前走至少 seconds 秒（倍速 600 跑一小会儿再暂停），再像调度器那样检查一次提醒 */
async function passSeconds(seconds: number): Promise<Reminder[]> {
  await api('POST', '/api/demo/clock', { action: 'speed', speed: 600 });
  await sleep(Math.ceil((seconds * 1000) / 600) + 5);
  await api('POST', '/api/demo/clock', { action: 'speed', speed: 0 });
  return app.scheduler.tick();
}

const elder = (body: AnyObj, statuses = [200]) => api('POST', '/api/elder/action', body, statuses);

/** 打印到点的提醒并逐个点“知道了” */
async function showAndAck(shown: Reminder[]): Promise<void> {
  console.log(`  到点的提醒 ${shown.length} 条`);
  const card = store.get().tripCard;
  for (const x of shown) {
    const r = card?.reminders.find((y) => y.id === x.id) ?? x;
    console.log(`  [${r.kind}] ${hm(r.triggerAt)}${r.audioUrl ? '（有语音）' : '（没有语音）'}`);
    console.log(`    普：${r.mandarin}`);
    console.log(`    粤：${r.dialect}`);
    await elder({ action: 'ack', reminderId: r.id });
  }
}

function printNowCard(): void {
  const s = store.get();
  const c = selectNowCard(s, nowOf(s));
  console.log(`  现在卡片：[${c.kind}] ${c.title}｜${c.lines.join(' / ')}`);
  if (c.keyInfo.length) console.log(`    ${c.keyInfo.map((k) => `${k.label}=${k.value}`).join('，')}`);
  if (c.notice) console.log(`    提示：${c.notice.text}${c.notice.dialect ? ` ｜粤：${c.notice.dialect}` : ''}`);
}

// ---------------------------------------------------------------------------
// 规划
// ---------------------------------------------------------------------------

const KIND_NAMES: Record<string, string> = {
  attraction: '景点',
  meal: '用餐',
  rest: '休息',
  medicine: '吃药',
  transit: '路上',
  hotel: '回酒店',
  free: '自由',
};

function printPlan(plan: Plan): void {
  for (const l of plan.legs) {
    console.log(
      `  ${l.direction === 'outbound' ? '去程' : '返程'} ${l.productId} ${l.fromName}→${l.toName} ${hm(l.departAt)}～${hm(l.arriveAt)} ` +
        `${l.seatClassName} ${l.price} 元/人`,
    );
  }
  if (plan.pickup) console.log(`  接站：${plan.pickup.name}，${hm(plan.pickup.meetAt)}，${plan.pickup.meetPoint}`);
  if (plan.hotel) {
    const h = plan.hotel;
    console.log(`  酒店：${h.name}（${h.roomName}）${h.pricePerNight} 元/晚 × ${h.nights} 晚 × ${h.rooms} 间，${h.areaName}`);
  }
  if (plan.services.length) console.log(`  服务：${plan.services.map((x) => `${x.name}${x.price}元`).join('、')}`);
  for (const d of plan.days) {
    console.log(`  【${d.date} ${d.title}】`);
    for (const slot of d.slots) {
      const time = `${slot.start}${slot.end ? `-${slot.end}` : ''}`;
      const spot = slot.attractionName ? `${slot.attractionName}${slot.aids?.length ? `（${slot.aids.join('、')}）` : ''}：` : '';
      console.log(`    ${time.padEnd(11)} ${KIND_NAMES[slot.kind] ?? slot.kind} ${spot}${slot.text}`);
    }
  }
  console.log(`  合计 ${plan.total} 元${plan.overBudget ? `，超预算 ${plan.overBudget} 元` : '，不超预算'}`);
}

function elderTitle(id: string | undefined): string {
  if (!id) return '爸妈';
  return store.get().request?.elders.find((e) => e.id === id)?.title ?? id;
}

/** 等进行中的一轮结束 */
async function waitTurnEnd(): Promise<'ok' | 'error' | 'timeout'> {
  const t0 = Date.now();
  while (Date.now() - t0 < TURN_WAIT_MS) {
    collectCalls();
    const p = store.get().planning;
    if (!p || !p.busy) return p?.error ? 'error' : 'ok';
    await sleep(200);
  }
  return 'timeout';
}

/** 一轮规划：start 发起（返回是否开始），等结束；出错时重试一次。打印回复、方案（有变化时）和追问 */
async function plannerTurn(name: string, expectMs: number, start: () => Promise<boolean>): Promise<void> {
  const chatBefore = store.get().chat.length;
  const planBefore = JSON.stringify(store.get().plan ?? null);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const t0 = Date.now();
    const callIds = new Set(stepModelIds);
    const started = attempt === 0 ? await start() : (await api('POST', '/api/planner/retry', {}, [202]), true);
    if (!started) throw new Error('没有开始新的一轮');
    const status = await waitTurnEnd();
    const ms = Date.now() - t0;
    collectCalls();
    const calls = [...stepModelIds]
      .filter((id) => !callIds.has(id))
      .map((id) => modelCalls.get(id)!)
      .filter((c) => c.feature === 'planner')
      .map((c) => c.ms);
    turns.push({ name: `${name}${attempt ? '（重试）' : ''}`, ms, expectMs, status, calls });
    console.log(
      `  规划耗时 ${ms} ms（目标 ${expectMs / 1000}s ${ms <= expectMs ? '内' : '，超出'}），模型调用 ${calls.length} 次 ` +
        `[${calls.map((m) => (m / 1000).toFixed(1)).join(', ')}]s，结果 ${status}`,
    );
    if (status === 'ok') break;
    if (status === 'timeout') throw new Error(`本轮超过 ${TURN_WAIT_MS / 1000}s 没有结束`);
    const error = store.get().planning?.error;
    console.log(`  本轮出错：${error}`);
    if (attempt === 1) throw new Error(`规划出错：${error}`);
    console.log('  重试一次…');
  }
  const s = store.get();
  for (const m of s.chat.slice(chatBefore)) {
    if (m.role === 'assistant') show(`AI 回复（${len(m.text)} 字）${m.error ? '[出错提示]' : ''}`, m.text);
    else if (m.role === 'child') console.log(`  子女：${m.text}`);
  }
  const changed = JSON.stringify(s.plan ?? null) !== planBefore;
  console.log(`  ---- 方案${s.plan ? (changed ? '（已更新）' : '（未改动）') : '（无）'} ----`);
  if (s.plan && changed) printPlan(s.plan);
  console.log(`  追问 ${s.pendingQuestions.length} 个`);
  for (const q of s.pendingQuestions) {
    console.log(`    [${elderTitle(q.elderId)}·${CARE_DIMENSION_NAMES[q.dimension]}] ${q.text}  选项：${q.options.join(' / ')}`);
  }
}

/** 按 dimension 和 elderId 找演示故事里的回答；没有准备时返回 null（跳过） */
function answerFor(q: CareQuestion): string | null {
  const same = story.careAnswers.filter((a) => a.dimension === (q.dimension as CareDimension));
  if (q.elderId) {
    const exact = same.find((a) => a.elderId === q.elderId) ?? same.find((a) => !a.elderId);
    return exact ? exact.text : null;
  }
  const shared = same.find((a) => !a.elderId);
  if (shared) return shared.text;
  if (same.length === 0) return null;
  return same.map((a) => `${elderTitle(a.elderId)}${a.text}`).join('；');
}

async function answerPending(): Promise<boolean> {
  const qs = [...store.get().pendingQuestions];
  if (qs.length === 0) return false;
  let started = false;
  for (const q of qs) {
    const answer = answerFor(q);
    const r = await api('POST', '/api/care-answer', { questionId: q.id, answer }, [200, 202]);
    console.log(`  回答 [${elderTitle(q.elderId)}·${CARE_DIMENSION_NAMES[q.dimension]}] ${q.text} —— ${answer ?? '跳过'}`);
    if (r.started === true) started = true;
  }
  return started || store.get().planning?.busy === true;
}

async function sendChat(text: string): Promise<boolean> {
  console.log(`  子女说：${text}`);
  const r = await api('POST', '/api/chat', { text }, [202]);
  return r.ok === true;
}

const allSlots = (plan: Plan) => plan.days.flatMap((d) => d.slots.map((s) => ({ ...s, date: d.date })));

// ---------------------------------------------------------------------------
// 方言检查
// ---------------------------------------------------------------------------

/** 行程卡所有播报内容：繁体字、时间和车次航班号是否照抄 */
function checkCardDialect(card: TripCard): void {
  const entries = spokenEntries(card);
  const seen = new Set<string>();
  const traditional: string[] = [];
  const keyLost: string[] = [];
  const unchanged: string[] = [];
  for (const e of entries) {
    if (seen.has(e.mandarin)) continue;
    seen.add(e.mandarin);
    const chars = [...new Set([...e.dialect].filter((ch) => TRADITIONAL.includes(ch) && !e.mandarin.includes(ch)))].join('');
    if (chars) traditional.push(`[${chars}] ${e.dialect}`);
    const keys = e.mandarin.match(/\d{1,2}:\d{2}|\b[GDCKZT]\d{1,4}\b|\b[A-Z]{2}\d{3,4}\b/g) ?? [];
    const lost = keys.filter((k) => !e.dialect.includes(k));
    if (lost.length) keyLost.push(`缺 ${lost.join('、')}：${e.mandarin} → ${e.dialect}`);
    if (e.dialect === e.mandarin) unchanged.push(e.mandarin);
  }
  console.log(`  播报内容 ${entries.length} 条（去重后 ${seen.size} 条）`);
  check(traditional.length === 0, '方言用简体字', `${traditional.length} 条有繁体字：${traditional.slice(0, 3).join(' ｜ ')}`);
  check(keyLost.length === 0, '时间、车次和航班号照抄', `${keyLost.length} 条：${keyLost.slice(0, 3).join(' ｜ ')}`);
  check(unchanged.length === 0, '每条都改写成了粤语', `${unchanged.length} 条与普通话相同：${unchanged.slice(0, 3).join(' ｜ ')}`);
}

/** 单句方言：简体字 */
function checkDialectText(label: string, mandarin: string | undefined, dialect: string | undefined): void {
  const chars = [...new Set([...(dialect ?? '')].filter((ch) => TRADITIONAL.includes(ch) && !(mandarin ?? '').includes(ch)))].join('');
  check(chars === '', `${label}用简体字`, chars);
}

// ---------------------------------------------------------------------------
// 汇总与收尾
// ---------------------------------------------------------------------------

function printSummary(): void {
  collectCalls();
  console.log('\n==================== 汇总 ====================');
  console.log('步骤 | 结果 | 耗时(ms) | 检查不符');
  for (const r of records) {
    console.log(
      `${r.name} | ${r.ok ? '成功' : '失败'} | ${r.ms} | ${r.issues.length ? r.issues.join('；') : '—'}${r.error ? ` | 错误：${r.error.slice(0, 200)}` : ''}`,
    );
  }
  console.log('\n规划每轮耗时：');
  for (const t of turns) {
    console.log(
      `  ${t.name}：${(t.ms / 1000).toFixed(1)}s（目标 ${t.expectMs / 1000}s，${t.ms <= t.expectMs ? '达标' : '超出'}），` +
        `${t.status}，模型调用 [${t.calls.map((m) => (m / 1000).toFixed(1)).join(', ')}]s`,
    );
  }
  console.log('\n模型调用（按功能）：');
  const byFeature = new Map<string, ModelCallLog[]>();
  for (const c of modelCalls.values()) byFeature.set(c.feature, [...(byFeature.get(c.feature) ?? []), c]);
  for (const [f, cs] of byFeature) {
    const ms = cs.map((c) => c.ms);
    console.log(
      `  ${f}（${cs[0]!.model}）：${cs.length} 次，平均 ${Math.round(ms.reduce((a, b) => a + b, 0) / ms.length)}ms，` +
        `最长 ${Math.max(...ms)}ms，失败 ${cs.filter((c) => !c.ok).length} 次`,
    );
  }
  const sc = [...speechCalls.values()];
  console.log(
    `语音调用：${sc.length} 次，失败 ${sc.filter((c) => !c.ok).length} 次` +
      `${sc.length ? `，平均 ${Math.round(sc.reduce((n, c) => n + c.ms, 0) / sc.length)}ms` : ''}`,
  );
  const failed = records.filter((r) => !r.ok).length;
  const issues = records.reduce((n, r) => n + r.issues.length, 0);
  console.log(`\n共 ${records.length} 步：成功 ${records.length - failed}，失败 ${failed}；检查不符 ${issues} 项。脚本总耗时 ${elapsed()}`);
}

let finished = false;
function finish(code: number): void {
  if (finished) return;
  finished = true;
  printSummary();
  console.log(code === 0 ? '\n=== CHECK-STORYLINE DONE ===' : '\n=== CHECK-STORYLINE FAILED ===');
  try {
    app.close();
    server.closeAllConnections?.();
    server.close();
  } catch {
    // 忽略
  }
  setTimeout(() => {
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // 忽略
    }
    process.exit(code);
  }, 200);
}

setTimeout(() => {
  console.log(`\n[超时] 脚本运行超过 ${TOTAL_LIMIT_MS / 60_000} 分钟，打印已有结果后退出`);
  finish(2);
}, TOTAL_LIMIT_MS).unref();

// ---------------------------------------------------------------------------
// 主线
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const planner = gateway.resolve('planner');
  console.log(`中转站：${loaded.app.openaiBaseUrl}，密钥${loaded.app.openaiApiKey ? '已配置' : '未配置'}`);
  console.log(`planner：${planner.model}（stream=${planner.stream}，推理强度 ${planner.reasoningEffort ?? '默认'}）`);
  for (const f of ['dialect', 'elderQa', 'helpCard'] as const) {
    const m = gateway.resolve(f);
    console.log(`${f}：${m.model}（推理强度 ${m.reasoningEffort ?? '默认'}）`);
  }
  console.log(`语音合成：${speech.ttsProvider}，粤语声音 ${speech.voiceFor('yue')}，语速 ${speech.rate}`);
  console.log(`语音缓存：${speech.cacheDir}`);
  console.log(`改写缓存：${join(loaded.app.dataDir, 'dialect-cache.json')}`);
  console.log(`演示状态（临时）：${join(tmp, 'state.json')}`);
  console.log(`服务：${base}`);

  let request: AnyObj | undefined;
  let hotelBefore: Plan['hotel'];
  let delayMin = 0;

  await step('1 填示例信息', async () => {
    const r = await api('POST', '/api/demo/sample');
    request = r.request as AnyObj;
    console.log(
      `  ${request.origin}→${request.destination} ${request.departDate}～${request.returnDate}，预算 ${request.budget} 元，` +
        `接站 ${request.pickup?.type}，长辈 ${request.elders.map((e: AnyObj) => `${e.title}${e.name}${e.age}岁(${e.dialect})`).join('、')}`,
    );
    console.log(`  备注：${request.note}`);
  });

  await step('2 提交出行信息，初版方案', async () => {
    if (!request) throw new Error('没有示例信息');
    await plannerTurn('初版方案', EXPECT_INITIAL_MS, async () => {
      await api('POST', '/api/trip-request', request);
      return store.get().planning?.busy === true;
    });
    const plan = store.get().plan;
    if (!plan) throw new Error('没有方案');
    const out = plan.legs.find((l) => l.direction === 'outbound');
    const ret = plan.legs.find((l) => l.direction === 'return');
    // 一等座要等交通方式的追问回答后才改（需求 5.4），初版只看车次
    check(out?.productId === 'G66', '去程 G66', `${out?.productId} ${out?.seatClassName}`);
    check(ret?.productId === 'CZ3106', '返程 CZ3106', ret?.productId);
    check(plan.pickup?.name === '张师傅', '张师傅接站', plan.pickup?.name);
  });

  for (let round = 1; round <= 2; round += 1) {
    if (store.get().pendingQuestions.length === 0) break;
    await step(`3.${round} 回答关怀追问（第 ${round} 轮）`, async () => {
      await plannerTurn(`关怀追问第 ${round} 轮`, EXPECT_EDIT_MS, answerPending);
    });
  }
  await step('3.x 关怀追问后的方案检查', async () => {
    const plan = store.get().plan;
    if (!plan) throw new Error('没有方案');
    const out = plan.legs.find((l) => l.direction === 'outbound');
    check(out?.productId === 'G66' && out.seatClassName === '一等座', '去程 G66 一等座', `${out?.productId} ${out?.seatClassName}`);
    console.log(`  合计 ${plan.total} 元，${plan.overBudget ? `超预算 ${plan.overBudget} 元` : '不超预算'}`);
    const wall = allSlots(plan).filter((s) => s.attractionName?.includes('长城'));
    if (wall.length === 0) console.log('  方案里没有长城');
    for (const w of wall) check((w.aids ?? []).some((a) => /缆车|索道/.test(a)), `${w.date} ${w.attractionName} 坐缆车`, (w.aids ?? []).join('、') || '没有代步');
    const profile = store.get().profile.filter((p) => p.source !== 'form');
    console.log(`  画像（来自回答和推断）${profile.length} 条：${profile.map((p) => `${elderTitle(p.elderId)}·${CARE_DIMENSION_NAMES[p.dimension]}：${p.text}`).join('；')}`);
  });

  await step(`4 “${story.childLines[0]}”`, async () => {
    await plannerTurn('升旗', EXPECT_EDIT_MS, () => sendChat(story.childLines[0]!));
    const reply = store.get().chat.filter((m) => m.role === 'assistant').at(-1)?.text ?? '';
    check(reply.includes('降旗'), '建议改看降旗');
  });

  await step(`5 “${story.childLines[1]}”`, async () => {
    await plannerTurn('改看降旗', EXPECT_EDIT_MS, () => sendChat(story.childLines[1]!));
    const plan = store.get().plan!;
    const flag = allSlots(plan).filter((s) => s.attractionId === 'bj-tiananmen' || /降旗/.test(s.text));
    check(flag.length > 0, '方案里有看降旗', '没有天安门广场或降旗的时间段');
    for (const f of flag) console.log(`  降旗：${f.date} ${f.start}${f.end ? `-${f.end}` : ''} ${f.text}`);
    hotelBefore = plan.hotel;
  });

  await step('6 “酒店便宜一点”', async () => {
    hotelBefore = store.get().plan?.hotel;
    await plannerTurn('酒店便宜一点', EXPECT_EDIT_MS, () => sendChat('酒店便宜一点'));
    const plan = store.get().plan!;
    const h = plan.hotel;
    console.log(`  酒店：${hotelBefore?.name}（${hotelBefore?.pricePerNight} 元/晚）→ ${h?.name}（${h?.pricePerNight} 元/晚）`);
    check(!!h && !!hotelBefore && h.pricePerNight < hotelBefore.pricePerNight, '换成更便宜的酒店');
    check(h?.hotelId === 'bj-hotel-tiantan-atour', '期望天坛东门亚朵', h?.hotelId);
    const reply = store.get().chat.filter((m) => m.role === 'assistant').at(-1)?.text ?? '';
    check(plan.total <= BUDGET || /预算/.test(reply), '不超预算或明确说明', `合计 ${plan.total}，超 ${plan.overBudget ?? 0}`);
    console.log(`  合计 ${plan.total} 元，${plan.overBudget ? `超预算 ${plan.overBudget} 元` : '不超预算'}`);
  });

  await step('7 支付，等行程卡方言和语音完成', async () => {
    const r = await api('POST', '/api/order/pay');
    const order = r.order as AnyObj;
    console.log(`  订单 ${order.id}：${order.total} 元，子订单 ${order.subOrders.length} 个（${[...new Set(order.subOrders.map((x: AnyObj) => x.category))].join('、')}）`);
    const t0 = Date.now();
    let last = '';
    await waitFor(
      '行程卡方言改写和语音预合成',
      () => {
        const c = store.get().tripCard?.compiled;
        const p = c ? `方言 ${c.dialectDone ? `完成 ${c.dialectReady}/${c.dialectTotal}` : '改写中'}，语音 ${c.audioReady ?? 0}/${c.audioTotal ?? '?'}${c.audioDone ? ' 完成' : ''}` : '编译中';
        if (p !== last) console.log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s] ${p}`);
        last = p;
        return c?.dialectDone === true && c.audioDone === true;
      },
      CARD_WAIT_MS,
    );
    const card = store.get().tripCard!;
    console.log(`  行程卡处理耗时 ${Date.now() - t0} ms，compiled = ${JSON.stringify(card.compiled)}`);
    check((card.compiled.audioFailed ?? 0) === 0, '语音全部合成', `失败 ${card.compiled.audioFailed}`);
    check(card.compiled.dialectReady === card.compiled.dialectTotal, '方言全部改写', `${card.compiled.dialectReady}/${card.compiled.dialectTotal}`);
    const leg = card.legs[0]!;
    const eve = card.reminders.find((x) => x.kind === 'eve');
    const seat = card.faq.find((f) => f.answerKey === 'seat');
    const examples: [string, string | undefined, string | undefined][] = [
      ['概要', card.overview.mandarin, card.overview.dialect],
      [`去程第 1 步 ${leg.steps[0]?.title}`, leg.steps[0]?.mandarin, leg.steps[0]?.dialect],
      [`去程第 4 步 ${leg.steps[3]?.title}`, leg.steps[3]?.mandarin, leg.steps[3]?.dialect],
      ['前一天提醒', eve?.mandarin, eve?.dialect],
      [`常见问题 ${seat?.label}`, seat?.answerMandarin, seat?.answerDialect],
      [`每日卡片 ${card.dayCards[1]?.title}`, card.dayCards[1]?.mandarin, card.dayCards[1]?.dialect],
    ];
    for (const [label, m, d] of examples) console.log(`  【${label}】\n    普：${m}\n    粤：${d}`);
    console.log(`  接站消息（发给${card.pickupMessage?.to}）：${card.pickupMessage?.text}`);
    checkCardDialect(card);
  });

  await step('8 送出行程卡（文字留言）', async () => {
    const text = story.voiceMessageText ?? '爸妈，结婚四十周年快乐！';
    const t0 = Date.now();
    const r = await api('POST', '/api/tripcard/send', { text });
    const m = r.message as AnyObj;
    console.log(`  送出接口 ${Date.now() - t0}ms`);
    console.log(`  留言：${m.text}\n    送出时的粤语：${m.dialectText ?? '（来不及，送出后补上）'}${m.audioUrl ? '（有语音）' : '（没有语音）'}`);
    console.log(`  时间线：${r.timeline?.text}`);
    console.log(`  接站消息 → ${r.pickupMessage?.to}：${r.pickupMessage?.text}`);
    // 送出最多等 1.5 秒朗读（需求 9.2），来不及时后台补上 dialectText 和 audioUrl
    if (!m.dialectText || !m.audioUrl) {
      await waitFor(
        '留言的方言朗读补上',
        () => {
          const x = store.get().tripCard?.message;
          return !!x?.dialectText && !!x.audioUrl;
        },
        SPEAK_WAIT_MS,
      ).catch((err: Error) => console.log(`  ${err.message}`));
      console.log(`  送出后 ${Date.now() - t0}ms 补上`);
    }
    const filled = store.get().tripCard?.message;
    console.log(`    粤：${filled?.dialectText ?? '（没有）'}${filled?.audioUrl ? '（有语音）' : '（没有语音）'}`);
    check(!!filled?.dialectText && filled.dialectText !== filled.text, '留言改写成粤语');
    check(!!filled?.audioUrl, '留言有语音');
    checkDialectText('留言', filled?.text, filled?.dialectText);
  });

  await step('9 长辈打开行程卡，不共享位置', async () => {
    const open = await elder({ action: 'open' });
    console.log(`  ${open.entry?.text}`);
    const consent = await elder({ action: 'consent', agree: false });
    console.log(`  ${consent.entry?.text}`);
    printNowCard();
  });

  await step('10 前一天 19:00 提醒，点“知道了”', async () => {
    await jumpPreset('eve');
    const shown = await passSeconds(6);
    check(shown.some((x) => x.kind === 'eve'), '前一天提醒到点', shown.map((x) => x.kind).join('、'));
    await showAndAck(shown);
  });

  await step('11 出发日出门提醒，“我到了”推进到上车', async () => {
    await jumpPreset('leave');
    const shown = await passSeconds(6);
    check(shown.some((x) => x.kind === 'leave'), '出门提醒到点', shown.map((x) => x.kind).join('、'));
    await showAndAck(shown);
    printNowCard();
    for (let i = 0; i < 3; i += 1) {
      const r = await elder({ action: 'arrived' });
      console.log(`  我到了 → ${r.entry?.text}`);
    }
    printNowCard();
  });

  await step('12 晚点 30 分钟，推后接站', async () => {
    const out = store.get().plan!.legs.find((l) => l.direction === 'outbound')!;
    await jumpAt(`${out.departAt.slice(0, 10)}T15:00:00+08:00`);
    const ev = await api('POST', '/api/demo/event', { type: 'delay', minutes: 30 });
    delayMin = 30;
    console.log(`  事件：${ev.entry?.text}`);
    const n = store.get().notifications.filter((x) => x.kind === 'delay').at(-1);
    if (!n) throw new Error('没有晚点通知');
    show('子女收到', n.text);
    const t0 = Date.now();
    await waitFor('晚点安抚改写和合成', () => store.get().tripCard!.delayNotice?.ready === true, SPEAK_WAIT_MS);
    let dn = store.get().tripCard!.delayNotice!;
    console.log(`  晚点安抚（${Date.now() - t0}ms 就绪）：\n    普：${dn.mandarin}\n    粤：${dn.dialect}${dn.audioUrl ? '（有语音）' : '（没有语音）'}`);
    checkDialectText('晚点安抚', dn.mandarin, dn.dialect);
    check(dn.dialect.includes('18:30') || !dn.mandarin.includes('18:30'), '晚点安抚照抄时间');
    const meetBefore = store.get().plan!.pickup!.meetAt;
    const r = await api('POST', '/api/care/delay-action', { notificationId: n.id, action: 'postponePickup' });
    console.log(`  推后接站：${hm(meetBefore)} → ${hm(r.pickup?.meetAt)}`);
    console.log(`  发给${r.pickupMessage?.to}：${r.pickupMessage?.text}`);
    check(r.pickup?.meetAt === addMinutes(meetBefore, 30), '接站时间推后 30 分钟');
    const t1 = Date.now();
    await waitFor(
      '推后接站的方言话',
      () => {
        const x = store.get().tripCard!.delayNotice;
        return x?.kind === 'pickup' && x.ready === true;
      },
      SPEAK_WAIT_MS,
    );
    dn = store.get().tripCard!.delayNotice!;
    console.log(`  告诉长辈（${Date.now() - t1}ms 就绪）：\n    普：${dn.mandarin}\n    粤：${dn.dialect}${dn.audioUrl ? '（有语音）' : '（没有语音）'}`);
    checkDialectText('推后接站', dn.mandarin, dn.dialect);
    printNowCard();
  });

  const ask = async (label: string, body: AnyObj, expect: (r: AnyObj) => void) =>
    step(`13 问答：${label}`, async () => {
      const t0 = Date.now();
      const r = await api('POST', '/api/elder/ask', body);
      const ms = Date.now() - t0;
      if (!r.recognized) {
        console.log(`  没听清（${r.reason}）：${r.retryDialect}`);
        throw new Error(`没有回答：${r.reason}`);
      }
      console.log(`  [${r.source}] 问：${r.question}（接口 ${ms}ms，服务端 ${r.ms}ms）`);
      console.log(`    粤（${len(r.answerDialect)} 字）：${r.answerDialect}`);
      console.log(`    普：${r.answerMandarin}`);
      console.log(`    unsure=${r.unsure}${r.audioUrl ? '，有语音' : '，没有语音'}`);
      // 约 60 字是自由提问的要求（elderQa 提示词）；常见问题用行程卡编译时的预生成答案，只记录字数
      if (r.source === 'model') check(len(r.answerDialect) <= 70, '回答约 60 字以内', `${len(r.answerDialect)} 字`);
      checkDialectText('回答', r.answerMandarin, r.answerDialect);
      expect(r);
    });

  await ask('常见问题 faq-weather', { faqId: 'faq-weather' }, (r) => check(r.source === 'faq', '常见问题用预生成答案'));
  await ask('常见问题 faq-pickup', { faqId: 'faq-pickup' }, (r) =>
    check(r.answerMandarin.includes('18:30'), '接站答案是推后后的 18:30'),
  );
  await ask('我哋几点到北京', { text: '我哋几点到北京' }, (r) => {
    check(r.unsure === false, 'unsure=false');
    check(/18:30|六点半/.test(r.answerDialect), '答出晚点后 18:30 到');
  });
  await ask('北京冻唔冻', { text: '北京冻唔冻' }, (r) => {
    check(r.unsure === false, 'unsure=false');
    check(/\d+\s*(度|℃)|冻|凍|冷/.test(r.answerDialect), '答出天气');
  });
  await ask('附近有冇好食嘅', { text: '附近有冇好食嘅' }, (r) => {
    check(r.unsure === true, 'unsure=true');
    check(/求助|女儿|阿女|电话|打俾|打畀|工作人员/.test(r.answerDialect), '引导求助或打给女儿');
  });

  await step('14 快到站提醒，出站', async () => {
    await jumpPreset('arriving');
    const shown = await passSeconds(6);
    check(shown.some((x) => x.kind === 'arriving'), '快到站提醒到点', shown.map((x) => x.kind).join('、'));
    await showAndAck(shown);
    const a = await elder({ action: 'arrived' });
    console.log(`  我到了 → ${a.entry?.text}`);
    const out = store.get().plan!.legs.find((l) => l.direction === 'outbound')!;
    await jumpAt(addMinutes(out.arriveAt, delayMin + 5));
    const b = await elder({ action: 'arrived' });
    console.log(`  我到了 → ${b.entry?.text}`);
    printNowCard();
  });

  await step('15.1 求助卡：常用求助 rail-pickup', async () => {
    const presets = await api('GET', '/api/help/presets');
    console.log(`  场景 ${presets.scene}/${presets.phase}：${presets.presets.map((p: AnyObj) => `${p.id}「${p.label}」`).join('、')}`);
    const r = await api('POST', '/api/help/card', { presetId: 'rail-pickup' });
    const c = r.card as AnyObj;
    console.log(`  [${c.source}]（${r.ms}ms）`);
    show('求助卡全文', c.text);
    console.log(`  给长辈听：${r.elderDialect}${r.elderAudioUrl ? '（有语音）' : '（没有语音）'}`);
    for (const k of ['您好', '我们只会讲粤语', '谢谢']) check(c.text.includes(k), `求助卡含“${k}”`);
  });

  await step('15.2 求助卡：文字“厕所喺边度”', async () => {
    const r = await api('POST', '/api/help/card', { text: '厕所喺边度' });
    if (!r.recognized) throw new Error(`没听清：${r.reason}`);
    const c = r.card as AnyObj;
    console.log(`  [${c.source}]（${r.ms}ms）需求：${c.need}`);
    show('求助卡全文', c.text);
    console.log(`  给长辈听：${r.elderDialect}${r.elderAudioUrl ? '（有语音）' : '（没有语音）'}`);
    check(c.source === 'model', '模型生成', c.source);
    for (const k of ['您好', '我们只会讲粤语', '谢谢']) check(c.text.includes(k), `求助卡含“${k}”`);
    check(/厕所|洗手间|卫生间/.test(c.need), '需求是找厕所', c.need);
    checkDialectText('给长辈听的话', c.text, r.elderDialect);
  });

  await step('16 工作人员回答（文字）', async () => {
    const r = await api('POST', '/api/help/reply', { text: '从北出口出去右转，坐电梯下到B2层' });
    if (!r.recognized) throw new Error(`没识别：${r.reason}`);
    console.log(`  （${r.ms}ms）普：${r.mandarin}\n    粤：${r.dialect}${r.audioUrl ? '（有语音）' : '（没有语音）'}，translated=${r.reply?.translated}`);
    check(r.reply?.translated === true && r.dialect !== r.mandarin, '翻译成粤语');
    check(/B2/i.test(r.dialect), '照抄 B2');
    checkDialectText('翻译', r.mandarin, r.dialect);
  });

  await step('17 见到张师傅、入住酒店（报平安）', async () => {
    const met = await elder({ action: 'met' });
    console.log(`  会合：${met.notification?.text}`);
    printNowCard();
    const hotel = await elder({ action: 'hotel' });
    console.log(`  入住：${hotel.notification?.text}`);
    const t0 = Date.now();
    await waitFor('本程结束的方言话', () => store.get().tripCard!.endNotice?.ready === true, SPEAK_WAIT_MS);
    const en = store.get().tripCard!.endNotice!;
    console.log(`  本程结束（${Date.now() - t0}ms 就绪）：\n    普：${en.mandarin}\n    粤：${en.dialect}${en.audioUrl ? '（有语音）' : '（没有语音）'}`);
    console.log(`  子女收到的报平安：${store.get().notifications.filter((x) => x.kind === 'safe').map((x) => x.text).join(' ｜ ')}`);
    checkDialectText('本程结束', en.mandarin, en.dialect);
  });

  await step('18 游玩日：出门提醒、到达景点、回酒店', async () => {
    await jumpPreset('tourDay');
    const shown = await passSeconds(6);
    check(shown.some((x) => x.kind === 'dayLeave'), '游玩日出门提醒到点', shown.map((x) => x.kind).join('、'));
    await showAndAck(shown);
    printNowCard();
    const a = await elder({ action: 'arrived' });
    console.log(`  到达：${a.entry?.text}`);
    const b = await elder({ action: 'hotel' });
    console.log(`  回酒店：${b.notification?.text}`);
    console.log(`  子女收到的报平安：${store.get().notifications.filter((x) => x.kind === 'safe').map((x) => x.text).join(' ｜ ')}`);
    const tl = store.get().timeline;
    console.log(`  时间线 ${tl.length} 条，最后 3 条：${tl.slice(-3).map((e) => `[${e.source}] ${e.text}`).join(' ｜ ')}`);
  });

  finish(records.every((r) => r.ok) ? 0 : 1);
}

main().catch((err) => {
  console.log('[脚本出错]', err);
  finish(1);
});
