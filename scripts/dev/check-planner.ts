// 临时脚本：用真实模型在进程内跑一遍规划助手的演示主线（任务 4.5）。不纳入 vitest。
// 运行：npx tsx scripts/dev/check-planner.ts [--effort=low|medium|high|minimal]
//   --effort 只在本次运行中覆盖 config/models.json 里 planner 的 reasoningEffort，便于比较。
// 步骤：提交出行信息 → 回答关怀追问（最多两轮）→ 想看升旗 → 改看降旗 → 酒店便宜一点。
// 每步等本轮结束，打印耗时、模型调用次数、进度、回复原文、方案摘要和追问；最后打印耗时汇总。
// 每轮最多等 150 秒，整个脚本最长 12 分钟；状态写在临时目录，结束时删除。不打印密钥。
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CareDimension, CareQuestion, DemoState, Plan } from '../../shared/types';
import { CARE_DIMENSION_NAMES } from '../../shared/types';
import { createApp } from '../../server/app';
import { loadConfig } from '../../server/config';
import { describePlan } from '../../server/planner';
import type { Logger } from '../../server/state/store';

const TURN_WAIT_MS = 150_000;
const SCRIPT_LIMIT_MS = 12 * 60_000;
const MAX_TURN_RETRIES = 2;
/** 预期耗时（毫秒）：初版方案 20 秒内，修改类 15 秒内 */
const EXPECT_INITIAL_MS = 20_000;
const EXPECT_EDIT_MS = 15_000;

const effortArg = process.argv.find((a) => a.startsWith('--effort='))?.slice('--effort='.length);

const dataDir = mkdtempSync(join(tmpdir(), 'xiaoxing-check-planner-'));
process.env.DATA_DIR = dataDir;
const loaded = loadConfig();
const planner = loaded.models.features.planner;
if (effortArg && planner) {
  planner.reasoningEffort = effortArg as NonNullable<typeof planner.reasoningEffort>;
}

const quietLogger: Logger = {
  log: () => {},
  warn: (...args: unknown[]) => console.log('  [warn]', ...args),
  error: (...args: unknown[]) => console.log('  [error]', ...args),
};

const app = createApp({ loaded, scheduler: false, logger: quietLogger });
const { store, gateway, dataset } = app.ctx;
const story = dataset.getDemoStory();
const server = createServer(app.handler);

// ---------------------------------------------------------------------------
// 记录与收尾
// ---------------------------------------------------------------------------

interface Attempt {
  ms: number;
  calls: number;
  status: 'ok' | 'error' | 'timeout' | 'skipped';
  error?: string;
  callMs: number[];
}
interface StepRecord {
  name: string;
  expectMs: number;
  attempts: Attempt[];
}
const records: StepRecord[] = [];
const scriptStart = Date.now();

function printSummary(): void {
  console.log('\n==================== 耗时汇总 ====================');
  console.log(`planner：${planner?.model ?? '默认'}，reasoningEffort=${planner?.reasoningEffort ?? '未设置'}`);
  for (const r of records) {
    r.attempts.forEach((a, i) => {
      const flag = a.status === 'ok' ? (a.ms <= r.expectMs ? '✓' : `✗ 超出 ${Math.round(r.expectMs / 1000)}s`) : '✗';
      console.log(
        `${r.name}${r.attempts.length > 1 ? `（第 ${i + 1} 次）` : ''}：${a.status} ${(a.ms / 1000).toFixed(1)}s，` +
          `模型调用 ${a.calls} 次 [${a.callMs.map((m) => (m / 1000).toFixed(1)).join(', ')}]s ${flag}${a.error ? ` ${a.error}` : ''}`,
      );
    });
  }
  console.log(`脚本总耗时 ${((Date.now() - scriptStart) / 1000).toFixed(0)}s`);
}

let finished = false;
function finish(code: number): never {
  if (!finished) {
    finished = true;
    printSummary();
    console.log(code === 0 ? '\n=== CHECK-PLANNER DONE ===' : '\n=== CHECK-PLANNER FAILED ===');
    try {
      app.close();
      server.close();
      server.closeAllConnections?.();
    } catch {
      // 忽略
    }
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // 忽略
    }
  }
  process.exit(code);
}

setTimeout(() => {
  console.log(`\n[超时] 脚本运行超过 ${SCRIPT_LIMIT_MS / 60_000} 分钟，打印已有结果后退出`);
  finish(1);
}, SCRIPT_LIMIT_MS);

// ---------------------------------------------------------------------------
// 接口调用
// ---------------------------------------------------------------------------

let baseUrl = '';
async function post(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 进度：在规划结束、planning 被删除之前记下最后一次的进度
let lastProgress: string[] = [];
store.subscribe((s: DemoState) => {
  if (s.planning?.progress) lastProgress = [...s.planning.progress];
});

const seenCalls = new Set<string>(gateway.getCalls().map((c) => c.id));
function newPlannerCalls(): { ms: number; ok: boolean; error?: string }[] {
  const fresh = gateway
    .getCalls()
    .filter((c) => !seenCalls.has(c.id))
    .reverse();
  for (const c of fresh) seenCalls.add(c.id);
  return fresh.filter((c) => c.feature === 'planner').map((c) => ({ ms: c.ms, ok: c.ok, ...(c.error ? { error: c.error } : {}) }));
}

/** 等进行中的一轮结束 */
async function waitTurnEnd(): Promise<'ok' | 'error' | 'timeout'> {
  const t0 = Date.now();
  while (Date.now() - t0 < TURN_WAIT_MS + 2000) {
    const p = store.get().planning;
    if (!p) return 'ok';
    if (!p.busy) return 'error';
    await sleep(200);
  }
  return 'timeout';
}

/**
 * 执行一步：start 发起这一轮（返回 false 表示没有开始），等本轮结束；出错时用 /api/planner/retry 重试。
 * 返回本步是否成功。
 */
async function runStep(name: string, expectMs: number, start: () => Promise<boolean>): Promise<boolean> {
  console.log(`\n==================== ${name} ====================`);
  const record: StepRecord = { name, expectMs, attempts: [] };
  records.push(record);
  const chatBefore = store.get().chat.length;
  const planBefore = JSON.stringify(store.get().plan ?? null);
  newPlannerCalls();

  for (let attempt = 0; attempt <= MAX_TURN_RETRIES; attempt += 1) {
    lastProgress = [];
    const t0 = Date.now();
    const started = attempt === 0 ? await start() : (await post('/api/planner/retry', {})).status === 202;
    if (!started) {
      record.attempts.push({ ms: 0, calls: 0, status: 'skipped', callMs: [] });
      console.log('  没有开始新的一轮');
      return false;
    }
    const status = await waitTurnEnd();
    const ms = Date.now() - t0;
    const calls = newPlannerCalls();
    const error = status === 'error' ? store.get().planning?.error : status === 'timeout' ? '等待超过 150 秒' : undefined;
    record.attempts.push({ ms, calls: calls.length, status, callMs: calls.map((c) => c.ms), ...(error ? { error } : {}) });
    console.log(
      `  耗时 ${(ms / 1000).toFixed(1)}s，模型调用 ${calls.length} 次（${calls.map((c) => `${(c.ms / 1000).toFixed(1)}s${c.ok ? '' : ` 失败：${c.error}`}`).join('，')}）`,
    );
    console.log(`  进度：${lastProgress.join(' → ') || '（无）'}`);
    if (status === 'ok') break;
    console.log(`  本轮${status === 'timeout' ? '超时' : '出错'}：${error}`);
    if (status === 'timeout') return false;
    if (attempt === MAX_TURN_RETRIES) return false;
    console.log('  重试这一轮…');
  }

  const s = store.get();
  const newMessages = s.chat.slice(chatBefore);
  for (const m of newMessages) {
    if (m.role === 'assistant') {
      console.log(`  ---- 回复（${m.text.length} 字）${m.error ? '（出错提示）' : ''} ----`);
      for (const line of m.text.split('\n')) console.log(`  | ${line}`);
    } else if (m.role === 'child') {
      console.log(`  子女：${m.text}`);
    }
  }
  const planChanged = JSON.stringify(s.plan ?? null) !== planBefore;
  console.log(`  ---- 方案${s.plan ? (planChanged ? '（已更新）' : '（未改动）') : '（无）'} ----`);
  if (s.plan && planChanged) printPlan(s.plan);
  printProfile(s);
  printQuestions(s.pendingQuestions);
  return true;
}

// ---------------------------------------------------------------------------
// 打印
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
  const request = store.get().request;
  const lines = describePlan(plan, request);
  // describePlan 的每日景点行另行展开为时间段
  const nDays = plan.days.length;
  const head = lines.slice(0, lines.length - 1 - nDays);
  for (const line of head) console.log(`  ${line}`);
  if (plan.pickup) console.log(`  接站时间：${plan.pickup.meetAt.slice(5, 16).replace('T', ' ')}`);
  for (const d of plan.days) {
    console.log(`  【${d.date} ${d.title}】`);
    for (const slot of d.slots) {
      const time = `${slot.start}${slot.end ? `-${slot.end}` : ''}`;
      const spot = slot.attractionName ? `${slot.attractionName}${slot.aids && slot.aids.length > 0 ? `（${slot.aids.join('、')}）` : ''}：` : '';
      console.log(`    ${time.padEnd(11)} ${KIND_NAMES[slot.kind] ?? slot.kind} ${spot}${slot.text}`);
    }
  }
  console.log(`  ${lines.at(-1)}`);
}

function elderTitle(id: string | undefined): string {
  if (!id) return '爸妈';
  return store.get().request?.elders.find((e) => e.id === id)?.title ?? id;
}

function printProfile(s: DemoState): void {
  if (s.profile.length === 0) return;
  console.log('  ---- 画像 ----');
  for (const p of s.profile) console.log(`  ${elderTitle(p.elderId)}·${CARE_DIMENSION_NAMES[p.dimension]}：${p.text}（${p.source}）`);
}

function printQuestions(qs: readonly CareQuestion[]): void {
  console.log(`  ---- 追问（${qs.length} 个） ----`);
  for (const q of qs) {
    console.log(`  [${elderTitle(q.elderId)}·${CARE_DIMENSION_NAMES[q.dimension]}] ${q.text}  选项：${q.options.join(' / ')}`);
  }
}

// ---------------------------------------------------------------------------
// 回答追问
// ---------------------------------------------------------------------------

/** 按 dimension 和 elderId 找演示故事里的回答；没有准备时返回 null（跳过） */
function answerFor(q: CareQuestion): string | null {
  const same = story.careAnswers.filter((a) => a.dimension === (q.dimension as CareDimension));
  if (q.elderId) {
    const exact = same.find((a) => a.elderId === q.elderId) ?? same.find((a) => !a.elderId);
    return exact ? exact.text : null;
  }
  // 问爸妈两位：优先不分长辈的回答，否则把各位长辈的回答合在一起（写明是谁）
  const shared = same.find((a) => !a.elderId);
  if (shared) return shared.text;
  if (same.length === 0) return null;
  return same.map((a) => `${elderTitle(a.elderId)}${a.text}`).join('；');
}

/** 回答当前所有追问；最后一个回答会开始 careAnswers 轮。返回是否开始了 */
async function answerPending(): Promise<boolean> {
  const qs = [...store.get().pendingQuestions];
  if (qs.length === 0) return false;
  let started = false;
  for (const q of qs) {
    const answer = answerFor(q);
    const r = await post('/api/care-answer', { questionId: q.id, answer });
    console.log(`  回答 [${elderTitle(q.elderId)}·${CARE_DIMENSION_NAMES[q.dimension]}] ${q.text} —— ${answer ?? '跳过'}（${r.status}）`);
    if (r.json.started === true) started = true;
  }
  if (!started && store.get().planning?.busy) started = true;
  return started;
}

async function sendChat(text: string): Promise<boolean> {
  for (let i = 0; i < 3; i += 1) {
    const r = await post('/api/chat', { text });
    if (r.status === 202) return true;
    console.log(`  /api/chat 返回 ${r.status}：${String(r.json.error ?? '')}`);
    if (r.status !== 409) return false;
    await waitTurnEnd();
  }
  return false;
}

// ---------------------------------------------------------------------------
// 主线
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  console.log(
    `中转站：${loaded.app.openaiBaseUrl}，密钥${loaded.app.openaiApiKey ? '已配置' : '未配置'}；` +
      `planner：${planner?.model}，stream=${planner?.stream}，reasoningEffort=${planner?.reasoningEffort ?? '未设置'}`,
  );
  console.log(`临时数据目录：${dataDir}`);

  const ok1 = await runStep('第 1 步 提交出行信息，等初版方案', EXPECT_INITIAL_MS, async () => {
    const r = await post('/api/trip-request', story.request);
    if (r.status !== 200) {
      console.log(`  /api/trip-request 返回 ${r.status}：${JSON.stringify(r.json)}`);
      return false;
    }
    return store.get().planning?.busy === true;
  });
  if (!ok1) finish(1);

  for (let round = 1; round <= 2; round += 1) {
    if (store.get().pendingQuestions.length === 0) break;
    const ok = await runStep(`第 2 步 回答追问（第 ${round} 轮）`, EXPECT_INITIAL_MS, answerPending);
    // 追问回答没有交给模型时，后面几步的结果没有意义
    if (!ok) finish(1);
  }

  const lines = ['爸爸一直想看天安门升国旗', '好，那就改看傍晚的降旗', '酒店便宜一点'];
  for (const [i, text] of lines.entries()) {
    await runStep(`第 ${i + 3} 步 “${text}”`, EXPECT_EDIT_MS, () => sendChat(text));
  }
  finish(0);
}

main().catch((err) => {
  console.log('[脚本出错]', err);
  finish(1);
});
