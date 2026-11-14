// 开发脚本（不纳入 vitest）：用真实 dialect 模型和真实语音验证回忆短片（任务 13.2）。
// 运行：npx tsx scripts/dev/check-memory.ts
//
// 直接调用 server/memory/index.ts 的 generateMemory：演示状态用 demoQaState 构造一张已结束的行程卡
// （不读写项目的 data/state.json），预置照片用 server/data/memory；语音缓存用项目的 data/tts-cache，与演示服务相同。
// 打印每个场景的日期、地点、粤语旁白、普通话、有没有语音、时长，以及生成耗时（目标 60 秒）和短片总长（目标 30～60 秒）。
// 总超时 3 分钟，结束时 process.exit。不打印密钥。
import { join } from 'node:path';
import { createApp, datasetDirOf, loadAppDataset } from '../../server/app';
import { loadConfig } from '../../server/config';
import { MEMORY_DIR_NAME } from '../../server/dataset';
import { demoQaState } from '../../server/elder/test-qa-fixture';
import { generateMemory } from '../../server/memory';
import { StateStore, type Logger } from '../../server/state/store';

const TOTAL_LIMIT_MS = 3 * 60_000;
const startedAt = Date.now();
const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;

const timer = setTimeout(() => {
  console.log(`[${elapsed()}] 总超时 3 分钟，退出`);
  process.exit(2);
}, TOTAL_LIMIT_MS);

const logger: Logger = {
  log: () => {},
  warn: (...a: unknown[]) => console.log(`  [${elapsed()}][warn]`, ...a),
  error: (...a: unknown[]) => console.log(`  [${elapsed()}][error]`, ...a),
};

const loaded = loadConfig();
const ds = loadAppDataset(loaded.app);
const memoryDir = join(datasetDirOf(loaded.app), MEMORY_DIR_NAME);

async function main(): Promise<void> {
  // 行程最后一天傍晚：返程已落地，行程结束
  const state = demoQaState(ds, '2026-11-01T19:00:00+08:00');
  const card = state.tripCard!;
  for (const leg of card.legs) leg.current = leg.steps.length - 1;
  card.tripEnded = true;
  const store = new StateStore({ state, logger });
  const app = createApp({ loaded, dataset: ds, logger, scheduler: false, store });
  const { gateway, speech } = app.ctx;
  const dialect = gateway.resolve('dialect');
  console.log(`[${elapsed()}] dialect 模型：${dialect.model}（${dialect.api}，超时 ${dialect.timeoutMs}ms）`);
  const t0 = Date.now();
  try {
    const m = await generateMemory({ store, gateway, speech, memoryDir, logger });
    const ms = Date.now() - t0;
    console.log(`\n[${elapsed()}] ${m.title}：${m.scenes.length} 个场景，总长 ${(m.totalMs / 1000).toFixed(1)} 秒，生成耗时 ${ms}ms（服务端 ${m.genMs}ms）`);
    for (const [i, s] of m.scenes.entries()) {
      console.log(`  ${i + 1}. ${s.dateLabel} ${s.place}  ${s.audioUrl ? '有语音' : '无语音'}  ${(s.durationMs / 1000).toFixed(1)}s  照片 ${s.photoUrl}`);
      console.log(`     粤语：${s.dialect}`);
      console.log(`     普通话：${s.mandarin}`);
    }
    console.log(`  时间线：${store.get().timeline.at(-1)?.text ?? ''}`);
    console.log(`  ${ms <= 60_000 ? '✓' : '✗'} 生成耗时 ≤ 60 秒；${m.totalMs >= 30_000 && m.totalMs <= 60_000 ? '✓' : '✗'} 总长 30～60 秒`);
  } catch (err) {
    console.log(`  失败：${(err as Error).message}`);
  }
  const calls = gateway.getCalls().filter((x) => x.feature === 'dialect');
  console.log('\n模型调用：');
  for (const x of calls) console.log(`  ${x.model} ${x.api} ${x.ok ? 'ok' : `失败：${x.error ?? ''}`} ${x.ms ?? ''}ms`);
  app.close();
}

main()
  .catch((err) => console.log(`[${elapsed()}] 脚本出错：${(err as Error).stack ?? err}`))
  .finally(() => {
    clearTimeout(timer);
    console.log(`[${elapsed()}] 结束`);
    process.exit(0);
  });
