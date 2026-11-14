// 开发脚本（不纳入 vitest）：用真实中转站和微软在线语音，在进程内跑一遍演示行程卡的后台处理（任务 5.3）。
// 运行：npx tsx scripts/dev/check-tripcard-audio.ts [--fresh] [--dialect-only]
//   --fresh         先删除项目的 data/dialect-cache.json，重新改写全部文字（量改写耗时、调提示词时用）
//   --dialect-only  只做方言改写，不合成语音
//
// 目录：
// - 演示状态写到临时目录的 state.json（结束时删除），不碰项目的 data/state.json；
// - 语音缓存和改写缓存都用项目的 data 目录（data/tts-cache、data/dialect-cache.json），与演示服务相同：
//   演示时同样的普通话直接命中改写缓存，得到同样的粤语文字，再命中语音缓存，不用等模型和合成。
// 总超时 10 分钟，结束时 process.exit。只打印结果和耗时，不打印密钥。
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModelGateway } from '../../server/ai';
import { loadConfig } from '../../server/config';
import { loadRealDataset } from '../../server/orders/test-plan';
import { createSpeechService } from '../../server/speech';
import { createInitialState, StateStore } from '../../server/state/store';
import { compileTripCard } from '../../server/tripcard/compile';
import { DIALECT_CACHE_FILE, DIALECT_PROMPT_VERSION, dialectCacheAt } from '../../server/tripcard/dialect';
import { processTripCard, spokenEntries } from '../../server/tripcard/pipeline';
import { DEMO_PAID_AT, demoTripCardInput } from '../../server/tripcard/test-card';
import type { Order, Plan, TripCard } from '../../shared/types';

const TOTAL_TIMEOUT_MS = 10 * 60_000;
const startedAt = Date.now();
const killer = setTimeout(() => {
  console.error(`\n超过 ${TOTAL_TIMEOUT_MS / 60_000} 分钟，退出`);
  process.exit(2);
}, TOTAL_TIMEOUT_MS);

const fresh = process.argv.includes('--fresh');
const dialectOnly = process.argv.includes('--dialect-only');
const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;

/** 常见的繁体字（简体中不用）：出现就说明改写没按要求用简体 */
const TRADITIONAL =
  '們個這點時車門開會號機場證藥媽記帶飯鐘邊對說話過還應從經準備實讓給與樓層處進檢頭買賣錢熱雙舊歲間東樂來後裡麼為國語請問電鐵務員醫廳館園遊覽觀氣溫風雲陽陰張長連達遠運動緊護輪導飲貨幣價區碼見聽講學識寫讀閱視聲響裝換轉據隨約訂購單龍鳳廟寶貴節慶燈關閉啟歡謝係搵諗幾覺嗎衛廁盡飛靜鬆兩';

async function main(): Promise<number> {
  const loaded = loadConfig();
  const projectData = loaded.app.dataDir;
  const tmp = mkdtempSync(join(tmpdir(), 'xiaoxing-check-audio-'));
  const warns: string[] = [];
  const logger = {
    log: (m: string) => console.log(`  [${elapsed()}] ${m}`),
    warn: (m: string) => {
      warns.push(m);
      console.log(`  [${elapsed()}] [warn] ${m}`);
    },
    error: (...a: unknown[]) => console.error(`  [${elapsed()}] [error]`, ...a),
  };

  try {
    const gateway = createModelGateway(loaded, { logger });
    let ttsFailures = 0;
    const speech = createSpeechService({ app: { rootDir: loaded.app.rootDir, dataDir: projectData }, models: loaded.models }, {
      logger,
      onCall: (r) => {
        if (!r.ok) ttsFailures += 1;
      },
    });
    const cacheFile = join(projectData, DIALECT_CACHE_FILE);
    if (fresh) rmSync(cacheFile, { force: true });
    const cache = dialectCacheAt(cacheFile, logger);

    const dialect = gateway.resolve('dialect');
    console.log(`中转站：${loaded.app.openaiBaseUrl}，密钥${loaded.app.openaiApiKey ? '已配置' : '未配置'}`);
    console.log(`方言改写：${dialect.model}（${dialect.api}，推理强度 ${dialect.reasoningEffort ?? '默认'}）`);
    console.log(`语音合成：${speech.ttsProvider}，粤语声音 ${speech.voiceFor('yue')}，语速 ${speech.rate}`);
    console.log(`语音缓存：${speech.cacheDir}`);
    console.log(`改写缓存：${cacheFile}（提示词版本 ${DIALECT_PROMPT_VERSION}，已有 ${cache.size} 条${fresh ? '，--fresh 已清空' : ''}）`);
    console.log(`演示状态：${join(tmp, 'state.json')}（临时）\n`);

    // 演示行程卡：与支付成功后 handleOrderPaid 写入的相同
    const ds = loadRealDataset();
    const input = demoTripCardInput(ds);
    const card0 = compileTripCard(input);
    const order: Order = {
      id: input.order.id,
      status: 'paid',
      paidAt: DEMO_PAID_AT,
      total: input.plan.total,
      packageType: input.request.packageType,
      packageName: '孝心旅行',
      subOrders: [],
    };
    const state = createInitialState({ baseDemo: DEMO_PAID_AT });
    state.clock.speed = 0;
    Object.assign(state, { request: input.request, plan: input.plan, profile: [...input.profile], order, tripCard: card0 });
    const store = new StateStore({ state, file: join(tmp, 'state.json'), logger });
    if (dialectOnly) {
      // 只改写：先把 audioDone 标为完成，后台处理就会跳过合成
      store.update((d) => {
        d.tripCard!.compiled.audioDone = true;
      });
    }

    let lastProgress = '';
    store.subscribe((s) => {
      const c = s.tripCard?.compiled;
      if (!c) return;
      const p = `方言 ${c.dialectDone ? `完成 ${c.dialectReady}/${c.dialectTotal}` : '改写中'}，语音 ${c.audioReady ?? 0}/${c.audioTotal ?? '?'}${c.audioDone ? ' 完成' : ''}（版本 ${s.version}）`;
      if (p !== lastProgress) console.log(`  [${elapsed()}] 进度：${p}`);
      lastProgress = p;
    });

    const versionBefore = store.version;
    const r = await processTripCard({ store, gateway, speech, logger }, order.id, { cache });
    const card = store.get().tripCard!;
    store.close();

    // ---- 方言改写 ----
    console.log(`\n== 方言改写 ==`);
    console.log(
      `  需要改写 ${r.dialect.total} 条（去重后），改写成功 ${r.dialect.rewritten} 条，命中改写缓存 ${r.dialect.cached} 条，` +
        `请求 ${r.dialect.batches} 批，失败批次 ${r.dialect.failedBatches}，专有数字被改动而保留原文 ${r.dialect.keyInfoChanged} 条，耗时 ${(r.dialect.ms / 1000).toFixed(1)}s`,
    );
    for (const c of gateway.getCalls().filter((x) => x.feature === 'dialect').reverse()) {
      console.log(`    ${c.id} ${c.model} ${c.ms}ms ${c.ok ? 'ok' : `失败：${c.error}`}`);
    }
    const countWarns = warns.filter((w) => w.includes('条数不对'));
    console.log(`  条数不对 ${countWarns.length} 次`);

    printExamples(card);
    const issues = checkDialect(card, input.plan);
    console.log(`\n  繁体字：${issues.traditional.length} 条`);
    for (const x of issues.traditional.slice(0, 10)) console.log(`    [${x.chars}] ${x.text}`);
    console.log(`  专有名称被改动：${issues.names.length} 处`);
    for (const x of issues.names.slice(0, 10)) console.log(`    「${x.name}」 ${x.mandarin} → ${x.dialect}`);
    console.log(`  没有改写（与普通话相同）：${issues.unchanged.length} 条`);
    for (const t of issues.unchanged.slice(0, 5)) console.log(`    ${t}`);

    // ---- 语音预合成 ----
    let badFiles = 0;
    if (!dialectOnly) {
      console.log(`\n== 语音预合成 ==`);
      console.log(
        `  需要合成 ${r.audio.total} 条（去重后），已有语音 ${r.audio.ready} 条，本次合成 ${r.audio.synthesized} 条（命中语音缓存 ${r.audio.cached}），` +
          `失败 ${r.audio.failed} 条，合成总耗时 ${(r.audio.ms / 1000).toFixed(1)}s`,
      );
      for (const e of spokenEntries(card)) {
        if (!e.audioUrl) continue;
        const file = speech.ttsFileForUrl(e.audioUrl);
        const head = file && existsSync(file) ? readFileSync(file).subarray(0, 3) : undefined;
        const mp3 = !!head && ((head[0] === 0xff && (head[1]! & 0xe0) === 0xe0) || head.toString('latin1') === 'ID3');
        if (!mp3) badFiles += 1;
      }
      const missing = spokenEntries(card).filter((e) => !e.audioUrl).length;
      console.log(`  没有语音的条目 ${missing} 个，音频文件不正常 ${badFiles} 个，语音调用失败 ${ttsFailures} 次`);
      const url = card.legs[0]!.steps[0]!.audioUrl;
      console.log(`  第一步出门的语音：${url ? speech.ttsFileForUrl(url) : '没有'}`);
    }

    console.log(`\n  状态写入次数 ${store.version - versionBefore}，compiled = ${JSON.stringify(card.compiled)}`);
    console.log(`  总耗时 ${elapsed()}，结果 ${r.status}`);
    const failed =
      r.status !== 'done' ||
      r.dialect.failedBatches > 0 ||
      issues.traditional.length > 0 ||
      issues.names.length > 0 ||
      r.dialect.keyInfoChanged > 0 ||
      countWarns.length > 0 ||
      r.audio.failed > 0 ||
      badFiles > 0;
    console.log(failed ? '\n有需要处理的问题（见上）' : '\n全部通过');
    return failed ? 1 : 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function printExamples(card: TripCard): void {
  const first = card.legs[0]!;
  const reminder = card.reminders.find((x) => x.kind === 'leave') ?? card.reminders[0]!;
  const eve = card.reminders.find((x) => x.kind === 'eve');
  const seat = card.faq.find((f) => f.answerKey === 'seat');
  const examples: [string, string, string][] = [
    ['概要', card.overview.mandarin, card.overview.dialect],
    [`第一步 ${first.steps[0]!.title}`, first.steps[0]!.mandarin, first.steps[0]!.dialect],
    [`第四步 ${first.steps[3]!.title}`, first.steps[3]!.mandarin, first.steps[3]!.dialect],
    [`提醒 ${reminder.kind}`, reminder.mandarin, reminder.dialect],
    ...(eve ? [[`提醒 ${eve.kind}`, eve.mandarin, eve.dialect] as [string, string, string]] : []),
    ...(seat ? [[`常见问题 ${seat.label}`, seat.answerMandarin, seat.answerDialect] as [string, string, string]] : []),
    [`每日卡片 ${card.dayCards[1]!.title}`, card.dayCards[1]!.mandarin, card.dayCards[1]!.dialect],
  ];
  console.log('\n  示例（普通话 → 粤语）：');
  for (const [label, m, d] of examples) console.log(`  【${label}】\n    普：${m}\n    粤：${d}`);
}

function checkDialect(card: TripCard, plan: Plan) {
  const names = new Set<string>();
  for (const l of card.legs) {
    names.add(l.fromName);
    names.add(l.toName);
    names.add(l.productId);
  }
  if (plan.hotel) names.add(plan.hotel.name);
  for (const d of plan.days) for (const s of d.slots) if (s.attractionName) names.add(s.attractionName);
  if (plan.pickup) {
    names.add(plan.pickup.name);
    if (plan.pickup.car?.plate) names.add(plan.pickup.car.plate);
    if (plan.pickup.phone) names.add(plan.pickup.phone);
  }
  const entries = spokenEntries(card);
  const traditional: { chars: string; text: string }[] = [];
  const nameIssues: { name: string; mandarin: string; dialect: string }[] = [];
  const unchanged: string[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    if (seen.has(e.mandarin)) continue;
    seen.add(e.mandarin);
    const chars = [...new Set([...e.dialect].filter((ch) => TRADITIONAL.includes(ch) && !e.mandarin.includes(ch)))].join('');
    if (chars) traditional.push({ chars, text: e.dialect });
    for (const n of names) if (e.mandarin.includes(n) && !e.dialect.includes(n)) nameIssues.push({ name: n, mandarin: e.mandarin, dialect: e.dialect });
    if (e.dialect === e.mandarin) unchanged.push(e.mandarin);
  }
  return { traditional, names: nameIssues, unchanged };
}

main()
  .then((code) => {
    clearTimeout(killer);
    process.exit(code);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
