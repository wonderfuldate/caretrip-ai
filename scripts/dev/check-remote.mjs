// 开发脚本（不纳入 vitest）：通过 HTTP 在已部署的服务上按演示主线走一遍（任务 14 最终检查点）。
// 运行：node scripts/dev/check-remote.mjs [http://10.178.38.51:8080]   （也可用环境变量 XX_BASE）
//
// 步骤与 scripts/dev/check-storyline.ts 相同，另加语音提问（服务端识别 yue.wav）、拍照问路、回忆短片和画像保存。
// 远端的提醒调度器是开着的：提醒到点用“倍速 600 跑一小会儿再暂停，再等 2 秒让调度器检查”。
// 开始时一键重置并把倍速调成 0；结束时再一键重置（画像 profiles.json 不受重置影响）。
// 每一步打印耗时和关键输出；单步失败记下来继续；最后打印汇总。总超时 20 分钟。不打印密钥。
import { readFileSync } from 'node:fs';

const BASE = (process.argv[2] ?? process.env.XX_BASE ?? 'http://10.178.38.51:8080').replace(/\/$/, '');
const TOTAL_LIMIT_MS = 20 * 60_000;
const TURN_WAIT_MS = 150_000;
const CARD_WAIT_MS = 7 * 60_000;
const SPEAK_WAIT_MS = 60_000;

const story = JSON.parse(readFileSync(new URL('../../server/data/demo-story.json', import.meta.url), 'utf8'));
const yueWav = readFileSync(new URL('../../models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8/test_wavs/yue.wav', import.meta.url));

const startedAt = Date.now();
const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hm = (iso) => (iso ? String(iso).slice(5, 16).replace('T', ' ') : '—');
const len = (s) => [...(s ?? '')].length;

const records = [];
let current;
const turns = [];

function check(ok, what, detail) {
  console.log(`  ${ok ? '✓' : '✗'} ${what}${!ok && detail ? `（${detail}）` : ''}`);
  if (!ok) current?.issues.push(what);
  return ok;
}

async function step(name, fn) {
  console.log(`\n==================== ${name} ====================  [${elapsed()}]`);
  const r = { name, ok: false, ms: 0, issues: [], note: '' };
  records.push(r);
  current = r;
  const t0 = Date.now();
  try {
    const note = await fn();
    if (typeof note === 'string') r.note = note;
    r.ok = true;
  } catch (err) {
    r.error = err?.message ?? String(err);
    console.log(`  ✗ 失败：${r.error}`);
  }
  r.ms = Date.now() - t0;
  console.log(`  —— ${r.ok ? '完成' : '失败'}，耗时 ${r.ms} ms${r.issues.length ? `，检查不符 ${r.issues.length} 项` : ''}`);
  return r.ok;
}

async function api(method, path, body, statuses = [200], { raw, contentType, timeoutMs = 180_000 } = {}) {
  const headers = {};
  let payload;
  if (raw) {
    headers['content-type'] = contentType;
    payload = raw;
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!statuses.includes(res.status)) throw new Error(`${method} ${path} 返回 ${res.status}：${text.slice(0, 600)}`);
  return json;
}

const getState = async () => (await api('GET', '/api/state')).state;

async function waitFor(what, cond, ms, everyMs = 500) {
  const until = Date.now() + ms;
  for (;;) {
    const s = await getState();
    if (cond(s)) return s;
    if (Date.now() > until) throw new Error(`等待超时（${Math.round(ms / 1000)}s）：${what}`);
    await sleep(everyMs);
  }
}

async function jumpPreset(key) {
  const r = await api('POST', '/api/demo/clock', { action: 'jump', preset: key });
  console.log(`  跳到「${key}」${hm(r.demoNow)}${r.skipped?.length ? `，跳过提醒 ${r.skipped.length} 条` : ''}`);
  return r.demoNow;
}
async function jumpAt(at) {
  const r = await api('POST', '/api/demo/clock', { action: 'jump', at });
  console.log(`  跳到 ${hm(r.demoNow)}${r.skipped?.length ? `，跳过提醒 ${r.skipped.length} 条` : ''}`);
}

/** 倍速 600 跑一小会儿再暂停，等 2 秒让远端调度器检查；返回状态为 shown 的提醒 */
async function passSeconds(seconds) {
  await api('POST', '/api/demo/clock', { action: 'speed', speed: 600 });
  await sleep(Math.ceil((seconds * 1000) / 600) + 5);
  const r = await api('POST', '/api/demo/clock', { action: 'speed', speed: 0 });
  console.log(`  倍速 600 跑了一下，现在 ${hm(r.demoNow)}`);
  await sleep(2000);
  const s = await getState();
  return (s.tripCard?.reminders ?? []).filter((x) => x.status === 'shown');
}

const elder = (body, statuses = [200]) => api('POST', '/api/elder/action', body, statuses);

async function showAndAck(shown) {
  console.log(`  显示中的提醒 ${shown.length} 条`);
  for (const r of shown) {
    console.log(`  [${r.kind}] ${hm(r.triggerAt)}${r.audioUrl ? '（有语音）' : '（没有语音）'}\n    普：${r.mandarin}\n    粤：${r.dialect}`);
    await elder({ action: 'ack', reminderId: r.id });
  }
}

/** 北京时间 ISO（+08:00）加若干分钟 */
const addMin = (iso, min) => `${new Date(new Date(iso).getTime() + min * 60_000 + 8 * 3600_000).toISOString().slice(0, 19)}+08:00`;

function printPlan(plan) {
  for (const l of plan.legs) {
    console.log(`  ${l.direction === 'outbound' ? '去程' : '返程'} ${l.productId} ${l.fromName}→${l.toName} ${hm(l.departAt)}～${hm(l.arriveAt)} ${l.seatClassName} ${l.price} 元/人`);
  }
  if (plan.pickup) console.log(`  接站：${plan.pickup.name}，${hm(plan.pickup.meetAt)}，${plan.pickup.meetPoint}`);
  if (plan.hotel) console.log(`  酒店：${plan.hotel.name} ${plan.hotel.pricePerNight} 元/晚 × ${plan.hotel.nights} 晚`);
  console.log(`  合计 ${plan.total} 元${plan.overBudget ? `，超预算 ${plan.overBudget} 元` : '，不超预算'}`);
}

let elders = [];
const elderTitle = (id) => (id ? (elders.find((e) => e.id === id)?.title ?? id) : '爸妈');

function answerFor(q) {
  const same = story.careAnswers.filter((a) => a.dimension === q.dimension);
  if (q.elderId) {
    const exact = same.find((a) => a.elderId === q.elderId) ?? same.find((a) => !a.elderId);
    return exact ? exact.text : null;
  }
  const shared = same.find((a) => !a.elderId);
  if (shared) return shared.text;
  if (same.length === 0) return null;
  return same.map((a) => `${elderTitle(a.elderId)}${a.text}`).join('；');
}

/** 一轮规划：start 发起后等 planning.busy 变回 false；出错时重试一次 */
async function plannerTurn(name, start) {
  const before = await getState();
  const chatBefore = before.chat.length;
  const planBefore = JSON.stringify(before.plan ?? null);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const t0 = Date.now();
    if (attempt === 0) await start();
    else await api('POST', '/api/planner/retry', {}, [202]);
    let s;
    let status = 'ok';
    try {
      s = await waitFor('本轮规划结束', (x) => !x.planning?.busy, TURN_WAIT_MS, 400);
      if (s.planning?.error) status = 'error';
    } catch {
      status = 'timeout';
    }
    const ms = Date.now() - t0;
    turns.push({ name: `${name}${attempt ? '（重试）' : ''}`, ms, status });
    console.log(`  规划耗时 ${ms} ms，结果 ${status}`);
    if (status === 'ok') break;
    if (status === 'timeout') throw new Error(`本轮超过 ${TURN_WAIT_MS / 1000}s 没有结束`);
    console.log(`  本轮出错：${s.planning.error}`);
    if (attempt === 1) throw new Error(`规划出错：${s.planning.error}`);
  }
  const s = await getState();
  for (const m of s.chat.slice(chatBefore)) {
    if (m.role === 'assistant') console.log(`  AI 回复（${len(m.text)} 字）：${m.text.replace(/\n/g, ' ／ ').slice(0, 300)}`);
    else if (m.role === 'child') console.log(`  子女：${m.text}`);
  }
  const changed = JSON.stringify(s.plan ?? null) !== planBefore;
  console.log(`  ---- 方案${s.plan ? (changed ? '（已更新）' : '（未改动）') : '（无）'} ----`);
  if (s.plan && changed) printPlan(s.plan);
  console.log(`  追问 ${s.pendingQuestions.length} 个`);
  for (const q of s.pendingQuestions) console.log(`    [${elderTitle(q.elderId)}·${q.dimension}] ${q.text}`);
  return s;
}

const allSlots = (plan) => plan.days.flatMap((d) => d.slots.map((x) => ({ ...x, date: d.date })));

function printSummary() {
  console.log('\n==================== 汇总 ====================');
  console.log('步骤 | 结果 | 耗时(ms) | 说明 | 检查不符');
  for (const r of records) {
    console.log(`${r.name} | ${r.ok ? '成功' : '失败'} | ${r.ms} | ${r.note || '—'} | ${r.issues.length ? r.issues.join('；') : '—'}${r.error ? ` | 错误：${r.error.slice(0, 200)}` : ''}`);
  }
  console.log('\n规划每轮耗时：');
  for (const t of turns) console.log(`  ${t.name}：${(t.ms / 1000).toFixed(1)}s，${t.status}`);
  const failed = records.filter((r) => !r.ok).length;
  const issues = records.reduce((n, r) => n + r.issues.length, 0);
  console.log(`\n共 ${records.length} 步：成功 ${records.length - failed}，失败 ${failed}；检查不符 ${issues} 项。总耗时 ${elapsed()}`);
}

let finished = false;
function finish(code) {
  if (finished) return;
  finished = true;
  printSummary();
  console.log(code === 0 ? '\n=== CHECK-REMOTE DONE ===' : '\n=== CHECK-REMOTE FAILED ===');
  setTimeout(() => process.exit(code), 100);
}
setTimeout(() => {
  console.log(`\n[超时] 超过 ${TOTAL_LIMIT_MS / 60_000} 分钟，打印已有结果后退出`);
  finish(2);
}, TOTAL_LIMIT_MS).unref();

async function main() {
  console.log(`远端服务：${BASE}`);
  const models = await api('GET', '/api/models');
  for (const f of ['planner', 'dialect', 'elderQa', 'helpCard', 'vision']) {
    const m = models.features?.[f];
    if (m) console.log(`  ${f}：${m.model ?? JSON.stringify(m).slice(0, 80)}`);
  }
  console.log(`  语音：${JSON.stringify(models.speech).slice(0, 300)}`);

  let request;
  let delayMin = 0;

  await step('0 一键重置，暂停时钟', async () => {
    await api('POST', '/api/demo/reset');
    const r = await api('POST', '/api/demo/clock', { action: 'speed', speed: 0 });
    console.log(`  演示时间 ${hm(r.demoNow)}`);
  });

  await step('1 填示例信息', async () => {
    const r = await api('POST', '/api/demo/sample');
    request = r.request;
    elders = request.elders;
    console.log(`  ${request.origin}→${request.destination} ${request.departDate}～${request.returnDate}，预算 ${request.budget} 元，长辈 ${request.elders.map((e) => `${e.title}${e.age}岁`).join('、')}`);
  });

  await step('2 提交出行信息，初版方案', async () => {
    if (!request) throw new Error('没有示例信息');
    const s = await plannerTurn('初版方案', () => api('POST', '/api/trip-request', request, [200, 202]));
    if (!s.plan) throw new Error('没有方案');
    const out = s.plan.legs.find((l) => l.direction === 'outbound');
    const ret = s.plan.legs.find((l) => l.direction === 'return');
    check(out?.productId === 'G66', '去程 G66', out?.productId);
    check(ret?.productId === 'CZ3106', '返程 CZ3106', ret?.productId);
    check(s.plan.pickup?.name === '张师傅', '张师傅接站', s.plan.pickup?.name);
    return `${out?.productId}/${ret?.productId}，${s.plan.total} 元`;
  });

  for (let round = 1; round <= 2; round += 1) {
    const pending = (await getState()).pendingQuestions;
    if (pending.length === 0) break;
    await step(`3.${round} 回答关怀追问（第 ${round} 轮）`, async () => {
      await plannerTurn(`追问第 ${round} 轮`, async () => {
        for (const q of pending) {
          const answer = answerFor(q);
          await api('POST', '/api/care-answer', { questionId: q.id, answer }, [200, 202]);
          console.log(`  回答 [${elderTitle(q.elderId)}·${q.dimension}] ${q.text} —— ${answer ?? '跳过'}`);
        }
      });
      return `${pending.length} 个追问`;
    });
  }

  await step('3.x 追问后的方案', async () => {
    const plan = (await getState()).plan;
    const out = plan.legs.find((l) => l.direction === 'outbound');
    check(out?.seatClassName === '一等座', '去程一等座', out?.seatClassName);
    for (const w of allSlots(plan).filter((x) => x.attractionName?.includes('长城'))) {
      check((w.aids ?? []).some((a) => /缆车|索道/.test(a)), `${w.date} 长城坐缆车`, (w.aids ?? []).join('、'));
    }
    return `${out?.productId} ${out?.seatClassName}，${plan.total} 元`;
  });

  await step(`4 “${story.childLines[0]}”`, async () => {
    const s = await plannerTurn('升旗', () => api('POST', '/api/chat', { text: story.childLines[0] }, [202]));
    const reply = s.chat.filter((m) => m.role === 'assistant').at(-1)?.text ?? '';
    check(reply.includes('降旗'), '建议改看降旗');
  });

  let hotelBefore;
  await step(`5 “${story.childLines[1]}”`, async () => {
    const s = await plannerTurn('降旗', () => api('POST', '/api/chat', { text: story.childLines[1] }, [202]));
    check(allSlots(s.plan).some((x) => x.attractionId === 'bj-tiananmen' || /降旗/.test(x.text)), '方案里有看降旗');
    hotelBefore = s.plan.hotel;
  });

  await step('6 “酒店便宜一点”', async () => {
    const s = await plannerTurn('酒店便宜一点', () => api('POST', '/api/chat', { text: '酒店便宜一点' }, [202]));
    const h = s.plan.hotel;
    console.log(`  酒店：${hotelBefore?.name}（${hotelBefore?.pricePerNight}）→ ${h?.name}（${h?.pricePerNight}）`);
    check(!!h && !!hotelBefore && h.pricePerNight < hotelBefore.pricePerNight, '换成更便宜的酒店');
    return `${h?.name} ${h?.pricePerNight} 元/晚，合计 ${s.plan.total}`;
  });

  await step('7 支付，等方言和语音完成', async () => {
    const r = await api('POST', '/api/order/pay');
    console.log(`  订单 ${r.order.id}：${r.order.total} 元，子订单 ${r.order.subOrders.length} 个`);
    const t0 = Date.now();
    let last = '';
    const s = await waitFor(
      '行程卡方言改写和语音预合成',
      (x) => {
        const c = x.tripCard?.compiled;
        const p = c ? `方言 ${c.dialectDone ? `完成 ${c.dialectReady}/${c.dialectTotal}` : '改写中'}，语音 ${c.audioReady ?? 0}/${c.audioTotal ?? '?'}${c.audioDone ? ' 完成' : ''}` : '编译中';
        if (p !== last) console.log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s] ${p}`);
        last = p;
        return c?.dialectDone === true && c.audioDone === true;
      },
      CARD_WAIT_MS,
      1000,
    );
    const c = s.tripCard.compiled;
    check((c.audioFailed ?? 0) === 0, '语音全部合成', `失败 ${c.audioFailed}`);
    check(c.dialectReady === c.dialectTotal, '方言全部改写', `${c.dialectReady}/${c.dialectTotal}`);
    console.log(`  概要粤语：${s.tripCard.overview.dialect}`);
    return `行程卡处理 ${((Date.now() - t0) / 1000).toFixed(1)}s，方言 ${c.dialectReady}/${c.dialectTotal}，语音 ${c.audioReady}/${c.audioTotal}`;
  });

  await step('8 送出行程卡（文字留言）', async () => {
    const t0 = Date.now();
    const r = await api('POST', '/api/tripcard/send', { text: story.voiceMessageText });
    console.log(`  送出接口 ${Date.now() - t0}ms，接站消息 → ${r.pickupMessage?.to}`);
    const s = await waitFor('留言的方言朗读', (x) => !!x.tripCard?.message?.dialectText && !!x.tripCard.message.audioUrl, SPEAK_WAIT_MS);
    const m = s.tripCard.message;
    console.log(`  留言粤语：${m.dialectText}（有语音）`);
    check(m.dialectText !== m.text, '留言改写成粤语');
  });

  await step('9 open、不共享位置（consent）', async () => {
    const a = await elder({ action: 'open' });
    const b = await elder({ action: 'consent', agree: false });
    console.log(`  ${a.entry?.text} ｜ ${b.entry?.text}`);
  });

  await step('10 前一天提醒 eve，ack', async () => {
    await jumpPreset('eve');
    const shown = await passSeconds(6);
    check(shown.some((x) => x.kind === 'eve'), 'eve 提醒已 shown', shown.map((x) => x.kind).join('、'));
    await showAndAck(shown);
    return shown.map((x) => x.kind).join('、');
  });

  await step('11 出门提醒 leave，arrived ×3', async () => {
    await jumpPreset('leave');
    const shown = await passSeconds(6);
    check(shown.some((x) => x.kind === 'leave'), 'leave 提醒已 shown', shown.map((x) => x.kind).join('、'));
    await showAndAck(shown);
    for (let i = 0; i < 3; i += 1) console.log(`  我到了 → ${(await elder({ action: 'arrived' })).entry?.text}`);
    return shown.map((x) => x.kind).join('、');
  });

  await step('12 晚点 30 分钟，推后接站', async () => {
    const plan = (await getState()).plan;
    const out = plan.legs.find((l) => l.direction === 'outbound');
    await jumpAt(`${out.departAt.slice(0, 10)}T15:00:00+08:00`);
    const ev = await api('POST', '/api/demo/event', { type: 'delay', minutes: 30 });
    delayMin = 30;
    console.log(`  事件：${ev.entry?.text}`);
    let s = await getState();
    const n = s.notifications.filter((x) => x.kind === 'delay').at(-1);
    if (!n) throw new Error('没有晚点通知');
    console.log(`  子女收到：${n.text}`);
    const t0 = Date.now();
    s = await waitFor('晚点安抚就绪', (x) => x.tripCard?.delayNotice?.ready === true, SPEAK_WAIT_MS);
    console.log(`  晚点安抚（${Date.now() - t0}ms）粤：${s.tripCard.delayNotice.dialect}`);
    const meetBefore = plan.pickup.meetAt;
    const r = await api('POST', '/api/care/delay-action', { notificationId: n.id, action: 'postponePickup' });
    console.log(`  推后接站：${hm(meetBefore)} → ${hm(r.pickup?.meetAt)}`);
    check(new Date(r.pickup?.meetAt).getTime() - new Date(meetBefore).getTime() === 30 * 60_000, '接站推后 30 分钟');
    s = await waitFor('推后接站的方言话', (x) => x.tripCard?.delayNotice?.kind === 'pickup' && x.tripCard.delayNotice.ready === true, SPEAK_WAIT_MS);
    console.log(`  告诉长辈：${s.tripCard.delayNotice.dialect}`);
    return `接站 ${hm(meetBefore)} → ${hm(r.pickup?.meetAt)}`;
  });

  const ask = (label, call, expect) =>
    step(`13 问答：${label}`, async () => {
      const t0 = Date.now();
      const r = await call();
      const ms = Date.now() - t0;
      if (!r.recognized) throw new Error(`没有回答：${r.reason}｜${r.retryDialect}`);
      console.log(`  [${r.source}] 问：${r.question}（接口 ${ms}ms，服务端 ${r.ms}ms）\n    粤：${r.answerDialect}\n    普：${r.answerMandarin}\n    unsure=${r.unsure}${r.audioUrl ? '，有语音' : '，没有语音'}`);
      check(!!r.audioUrl, '回答有语音');
      expect?.(r);
      return `[${r.source}] ${ms}ms，问“${r.question}”`;
    });

  await ask('常见问题 faq-weather', () => api('POST', '/api/elder/ask', { faqId: 'faq-weather' }), (r) => check(r.source === 'faq', '用预生成答案'));
  await ask('文字“我哋几点到北京”', () => api('POST', '/api/elder/ask', { text: '我哋几点到北京' }), (r) => check(/18:30|六点半/.test(r.answerDialect), '答出晚点后 18:30'));
  await ask('语音 yue.wav（服务端识别）', () => api('POST', '/api/elder/ask', undefined, [200], { raw: yueWav, contentType: 'audio/wav' }), (r) =>
    check(len(r.question) > 4, '识别出文字', r.question),
  );

  await step('14 快到站提醒 arriving，出站', async () => {
    await jumpPreset('arriving');
    const shown = await passSeconds(6);
    check(shown.some((x) => x.kind === 'arriving'), 'arriving 提醒已 shown', shown.map((x) => x.kind).join('、'));
    await showAndAck(shown);
    console.log(`  我到了 → ${(await elder({ action: 'arrived' })).entry?.text}`);
    const out = (await getState()).plan.legs.find((l) => l.direction === 'outbound');
    await jumpAt(addMin(out.arriveAt, delayMin + 5));
    console.log(`  我到了 → ${(await elder({ action: 'arrived' })).entry?.text}`);
  });

  await step('15.1 求助预设卡', async () => {
    const presets = await api('GET', '/api/help/presets');
    console.log(`  场景 ${presets.scene}/${presets.phase}：${presets.presets.map((p) => p.id).join('、')}`);
    const id = presets.presets.find((p) => p.id === 'rail-pickup')?.id ?? presets.presets[0]?.id;
    const r = await api('POST', '/api/help/card', { presetId: id });
    console.log(`  [${r.card.source}] ${id}（${r.ms}ms）\n    ${r.card.text.replace(/\n/g, ' ／ ')}\n    给长辈听：${r.elderDialect}${r.elderAudioUrl ? '（有语音）' : '（没有语音）'}`);
    for (const k of ['您好', '我们只会讲粤语', '谢谢']) check(r.card.text.includes(k), `求助卡含“${k}”`);
    return id;
  });

  await step('15.2 工作人员文字回答', async () => {
    const r = await api('POST', '/api/help/reply', { text: '从北出口出去右转，坐电梯下到B2层' });
    if (!r.recognized) throw new Error(`没识别：${r.reason}`);
    console.log(`  （${r.ms}ms）粤：${r.dialect}${r.audioUrl ? '（有语音）' : '（没有语音）'}`);
    check(r.reply?.translated === true && r.dialect !== r.mandarin, '翻译成粤语');
    check(/B2/i.test(r.dialect), '照抄 B2');
    return `${r.ms}ms`;
  });

  await step('16 拍照问路（预置照片 bj-west-north-exit-2）', async () => {
    const t0 = Date.now();
    const r = await api('POST', '/api/elder/photo', { presetId: 'bj-west-north-exit-2' });
    const ms = Date.now() - t0;
    console.log(`  接口 ${ms}ms，服务端 ${r.ms}ms，matched=${r.matched}\n    牌子：${r.signText ?? '—'}\n    粤：${r.dialect}\n    普：${r.mandarin}${r.audioUrl ? '（有语音）' : '（没有语音）'}`);
    check(r.matched === true, '认出指示牌');
    check(!!r.audioUrl, '有语音');
    return `${ms}ms，matched=${r.matched}`;
  });

  await step('17 met、hotel（本程结束）', async () => {
    const met = await elder({ action: 'met' });
    console.log(`  会合：${met.notification?.text}`);
    const hotel = await elder({ action: 'hotel' });
    console.log(`  入住：${hotel.notification?.text}`);
    const s = await waitFor('本程结束的方言话', (x) => x.tripCard?.endNotice?.ready === true, SPEAK_WAIT_MS);
    console.log(`  本程结束粤：${s.tripCard.endNotice.dialect}`);
  });

  await step('18 游玩日 tourDay：提醒、arrived、hotel', async () => {
    await jumpPreset('tourDay');
    const shown = await passSeconds(6);
    check(shown.some((x) => x.kind === 'dayLeave'), 'dayLeave 提醒已 shown', shown.map((x) => x.kind).join('、'));
    await showAndAck(shown);
    console.log(`  到达：${(await elder({ action: 'arrived' })).entry?.text}`);
    console.log(`  回酒店：${(await elder({ action: 'hotel' })).notification?.text}`);
    return shown.map((x) => x.kind).join('、');
  });

  await step('19 生成回忆短片', async () => {
    const t0 = Date.now();
    const r = await api('POST', '/api/memory/generate', undefined, [200], { timeoutMs: 240_000 });
    const ms = Date.now() - t0;
    const m = r.memory;
    console.log(`  接口 ${ms}ms，status=${m.status}，${m.title}，${m.scenes.length} 个场景，总长 ${(m.totalMs / 1000).toFixed(1)}s，genMs=${m.genMs}`);
    for (const sc of m.scenes) console.log(`    ${sc.dateLabel} ${sc.place}：${sc.dialect}${sc.audioUrl ? '（有语音）' : '（没有语音）'}  ${sc.photoUrl}`);
    check(m.status === 'ready', '短片 ready', m.error);
    check(m.scenes.every((x) => !!x.audioUrl), '每个场景有配音');
    // 抽查一张照片和一段配音能取到
    const sc = m.scenes[0];
    if (sc) {
      for (const u of [sc.photoUrl, sc.audioUrl].filter(Boolean)) {
        const res = await fetch(`${BASE}${u}`);
        check(res.status === 200, `GET ${u} 200`, String(res.status));
        await res.arrayBuffer();
      }
    }
    return `${(ms / 1000).toFixed(1)}s，${m.scenes.length} 个场景，${(m.totalMs / 1000).toFixed(1)}s 长`;
  });

  await step('20 画像保存 /api/profiles/save', async () => {
    const r = await api('POST', '/api/profiles/save', {});
    console.log(`  saved=${JSON.stringify(r.saved)} empty=${JSON.stringify(r.empty)}`);
    for (const e of r.elders) console.log(`    ${e.key}（${e.title ?? ''}）${e.items.length} 条：${e.items.map((i) => i.text).join('；').slice(0, 200)}`);
    check(r.saved.length > 0, '保存了画像');
    return `保存 ${r.saved.join('、')}`;
  });

  await step('21 一键重置（画像保留）', async () => {
    await api('POST', '/api/demo/reset');
    const s = await getState();
    const p = await api('GET', '/api/profiles');
    console.log(`  重置后：plan=${!!s.plan} tripCard=${!!s.tripCard} memory=${!!s.memory}，倍速 ${s.clock.speed}；已保存画像 ${p.elders.length} 位`);
    check(!s.plan && !s.tripCard, '回到初始状态');
    check(p.elders.length > 0, '画像保留');
    return `画像 ${p.elders.map((e) => e.key).join('、')}`;
  });

  finish(records.every((r) => r.ok) ? 0 : 1);
}

main().catch((err) => {
  console.log('[脚本出错]', err);
  finish(1);
});
