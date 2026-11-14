// 开发脚本：用真实数据和演示方案编译一张行程卡，打印编译结果和几个时间点的现在卡片（任务 5.3）。不调用模型，不纳入 vitest。
// 运行：npx tsx scripts/dev/check-tripcard.ts [--json]
//   默认打印摘要（陪行步骤、提醒、接站消息、概要、每日卡片）；--json 打印完整的行程卡 JSON。
import { selectNowCard } from '../../shared/now-card';
import { compileTripCard } from '../../server/tripcard/compile';
import { loadRealDataset } from '../../server/orders/test-plan';
import { demoTripCardInput } from '../../server/tripcard/test-card';

const ds = loadRealDataset();
const input = demoTripCardInput(ds);
const card = compileTripCard(input);

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(card, null, 1));
} else {
  for (const leg of card.legs) {
    console.log(`\n【${leg.direction === 'outbound' ? '去程' : '返程'} ${leg.productId} ${leg.fromName}→${leg.toName} 座位 ${leg.seatText}】`);
    leg.steps.forEach((s, i) => console.log(`  ${i + 1}. ${s.title}：${s.mandarin}`));
  }
  console.log('\n【提醒】');
  for (const r of card.reminders) console.log(`  ${r.triggerAt.slice(5, 16).replace('T', ' ')} ${r.kind.padEnd(9)} ${r.status}  ${r.mandarin}`);
  console.log(`\n【接站消息 → ${card.pickupMessage?.to ?? '无'}】\n  ${card.pickupMessage?.text ?? ''}`);
  console.log(`\n【概要】\n  ${card.overview.mandarin}`);
  console.log('\n【每日卡片】');
  for (const d of card.dayCards) console.log(`  ${d.title}：${d.mandarin}`);
  console.log(`\n【常见问题】${card.faq.length} 条`);
  for (const f of card.faq) console.log(`  ${f.id}${f.date ? ` ${f.date}` : ''}：${f.answerMandarin}`);
}

console.log('\n【现在卡片】');
const times = [
  '2026-10-26T20:00:00+08:00',
  '2026-10-27T20:00:00+08:00',
  '2026-10-28T07:00:00+08:00',
  '2026-10-29T08:30:00+08:00',
  '2026-10-29T10:00:00+08:00',
  '2026-10-29T12:30:00+08:00',
  '2026-10-30T07:45:00+08:00',
  '2026-10-29T22:00:00+08:00',
  '2026-11-02T09:00:00+08:00',
];
for (const t of times) {
  const now = selectNowCard({ tripCard: card, plan: input.plan, request: input.request }, t);
  console.log(`  ${t.slice(5, 16).replace('T', ' ')} [${now.kind}] ${now.title} | ${now.lines.join(' / ')}`);
}
