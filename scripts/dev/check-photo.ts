// 开发脚本（不纳入 vitest）：用真实 vision 模型和真实语音验证拍照问路（任务 13.1）。
// 运行：npx tsx scripts/dev/check-photo.ts
//
// 直接调用 server/elder/photo.ts 的 askPhoto：演示状态用 demoQaState 构造（不读写项目的 data/state.json），
// 长辈拍的照片存到临时目录（结束时删除）；语音缓存用项目的 data/tts-cache，与演示服务相同。
// 用例：去程出站（北京西站北2出站口）、返程过完安检去登机口（大兴机场候机区）、游玩日在故宫（午门前指示牌），
// 以及把北京西站那张当作长辈上传的照片（不带牌子文字参考）。
// 打印 signText、方向、matched 和耗时（目标 8 秒）。总超时 3 分钟，结束时 process.exit。不打印密钥。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addMinutes } from '../../shared/time';
import type { DemoState } from '../../shared/types';
import { createApp, datasetDirOf, loadAppDataset } from '../../server/app';
import { loadConfig } from '../../server/config';
import { PHOTOS_DIR_NAME } from '../../server/dataset';
import { askPhoto, type PhotoInput } from '../../server/elder/photo';
import { demoQaState } from '../../server/elder/test-qa-fixture';
import { StateStore, type Logger } from '../../server/state/store';

const TOTAL_LIMIT_MS = 3 * 60_000;
const TARGET_MS = 8000;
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
const tmp = mkdtempSync(join(tmpdir(), 'xiaoxing-check-photo-'));
const photosDir = join(datasetDirOf(loaded.app), PHOTOS_DIR_NAME);

/** 去程到站出站：北京西站，陪行在“出站” */
function arriveState(): DemoState {
  const s = demoQaState(ds, '2026-10-28T18:30:00+08:00');
  const leg = s.tripCard!.legs.find((l) => l.direction === 'outbound')!;
  leg.current = Math.max(0, leg.steps.findIndex((x) => x.key === 'exit'));
  return s;
}

/** 返程：大兴机场过完安检，陪行在“登机” */
function airportState(): DemoState {
  const base = demoQaState(ds, '2026-10-28T18:30:00+08:00');
  const leg = base.tripCard!.legs.find((l) => l.direction === 'return')!;
  const s = demoQaState(ds, addMinutes(leg.departAt, -50));
  const r = s.tripCard!.legs.find((l) => l.direction === 'return')!;
  s.tripCard!.legs.find((l) => l.direction === 'outbound')!.current = 6;
  r.current = Math.max(0, r.steps.findIndex((x) => x.key === 'board'));
  return s;
}

/** 游玩日：在故宫 */
const palaceState = (): DemoState => demoQaState(ds, '2026-10-29T09:30:00+08:00');

const cases: { name: string; state: () => DemoState; input: () => PhotoInput }[] = [
  { name: '北京西站·北2出站口（预置，去程出站）', state: arriveState, input: () => ({ kind: 'preset', presetId: 'bj-west-north-exit-2' }) },
  { name: '大兴机场·候机区（预置，返程去登机口）', state: airportState, input: () => ({ kind: 'preset', presetId: 'pkx-gates-baggage' }) },
  { name: '故宫·午门前（预置，游玩日）', state: palaceState, input: () => ({ kind: 'preset', presetId: 'palace-museum-meridian-signs' }) },
  {
    name: '北京西站·北2出站口（当作长辈上传，无文字参考）',
    state: arriveState,
    input: () => ({ kind: 'upload', mediaType: 'image/jpeg', image: new Uint8Array(readFileSync(join(photosDir, 'bj-west-north-exit-2.jpg'))) }),
  },
];

async function main(): Promise<void> {
  const app = createApp({ loaded, dataset: ds, logger, scheduler: false, store: new StateStore({ state: palaceState(), logger }) });
  const { gateway, speech } = app.ctx;
  const vision = gateway.resolve('vision');
  console.log(`[${elapsed()}] vision 模型：${vision.model}（${vision.api}${vision.reasoningEffort ? `，推理强度 ${vision.reasoningEffort}` : ''}，超时 ${vision.timeoutMs}ms）`);
  const results: { name: string; ms: number; matched: boolean }[] = [];
  for (const c of cases) {
    const store = new StateStore({ state: c.state(), logger });
    console.log(`\n[${elapsed()}] ${c.name}`);
    const t0 = Date.now();
    try {
      const r = await askPhoto({ store, dataset: ds, gateway, speech, mediaDir: tmp, photosDir, logger }, c.input());
      const ms = Date.now() - t0;
      results.push({ name: c.name, ms, matched: r.matched });
      console.log(`  matched=${r.matched}  耗时 ${ms}ms（服务端 ${r.ms}ms）${ms > TARGET_MS ? '  超过 8 秒目标' : ''}`);
      console.log(`  signText：${r.signText ?? '（无）'}`);
      console.log(`  方言：${r.dialect}`);
      console.log(`  普通话：${r.mandarin}`);
      console.log(`  语音：${r.audioUrl ?? '（无）'}  照片：${r.photoUrl}`);
      console.log(`  时间线：${store.get().timeline.at(-1)?.text ?? ''}`);
    } catch (err) {
      results.push({ name: c.name, ms: Date.now() - t0, matched: false });
      console.log(`  失败：${(err as Error).message}`);
    }
  }
  const calls = gateway.getCalls().filter((x) => x.feature === 'vision');
  console.log('\n模型调用：');
  for (const x of calls) console.log(`  ${x.model} ${x.api} ${x.ok ? 'ok' : `失败：${x.error ?? ''}`} ${x.ms ?? ''}ms`);
  console.log('\n汇总：');
  for (const r of results) console.log(`  ${r.ms <= TARGET_MS ? '✓' : '✗'} ${r.ms}ms matched=${r.matched}  ${r.name}`);
  app.close();
}

main()
  .catch((err) => console.log(`[${elapsed()}] 脚本出错：${(err as Error).stack ?? err}`))
  .finally(() => {
    clearTimeout(timer);
    rmSync(tmp, { recursive: true, force: true });
    console.log(`[${elapsed()}] 结束`);
    process.exit(0);
  });
