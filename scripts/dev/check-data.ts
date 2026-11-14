// 开发脚本：校验 server/data 下的演示数据，打印主要查询的摘要，并核算演示主线的价格。不纳入 vitest。
// 运行：npx tsx scripts/dev/check-data.ts
// 校验失败时打印全部问题（文件、第几条、字段）并以非 0 退出。
import {
  DatasetValidationError,
  describeIssue,
  loadDatasetFromDir,
  ticketPriceFor,
  type Dataset,
  type Hotel,
  type RoomType,
} from '../../server/dataset';

const DATA_DIR = 'server/data';

function load(): Dataset {
  try {
    return loadDatasetFromDir(DATA_DIR);
  } catch (err) {
    if (err instanceof DatasetValidationError) {
      console.log(`✗ 演示数据校验失败（${err.issues.length} 处）：`);
      for (const issue of err.issues) console.log(`  - ${describeIssue(issue)}`);
    } else {
      console.log(`✗ 演示数据读取失败：${(err as Error).message}`);
    }
    process.exit(1);
  }
}

const ds = load();
const d = ds.data;
console.log(
  `✓ 校验通过：目的地 ${d.destinations.length}、车次 ${d.trains.length}、航班 ${d.flights.length}、站点 ${d.stations.length}、` +
    `服务 ${d.services.length}、酒店 ${d.hotels.length}、景点 ${d.attractions.length}、天气 ${d.weather.length}、` +
    `套餐 ${d.packages.length}、求助模板 ${d.helpPresets.length}、常见问题 ${d.faq.length}\n`,
);

const day = (offset: number) => (offset > 0 ? `+${offset}` : '');
const priceOf = (list: readonly { code: string; price: number; available: boolean }[], code: string) => {
  const c = list.find((x) => x.code === code);
  return c ? `${c.price}${c.available ? '' : '(无票)'}` : '-';
};

function section(title: string, lines: string[]): void {
  console.log(`【${title}】${lines.length} 条`);
  for (const l of lines) console.log(`  ${l}`);
  console.log('');
}

// ---------------------------------------------------------------------------
// 查询摘要
// ---------------------------------------------------------------------------

function trains(from: string, to: string, date: string): void {
  const list = ds.searchTrains({ from, to, date });
  section(
    `高铁 ${from}→${to} ${date}`,
    list.map(
      (t) =>
        `${t.id} ${t.from.name} ${t.departTime} → ${t.to.name} ${t.arriveTime}${day(t.arriveDayOffset)}` +
        ` ${t.durationMin}分 一等座 ${priceOf(t.seatClasses, 'first')} 适老 ${t.elderScore}`,
    ),
  );
}

function flights(from: string, to: string, date: string): void {
  const list = ds.searchFlights({ from, to, date });
  section(
    `航班 ${from}→${to} ${date}`,
    list.map(
      (f) =>
        `${f.id} ${f.from.name}${f.from.terminal} ${f.departTime} → ${f.to.name}${f.to.terminal} ${f.arriveTime}${day(f.arriveDayOffset)}` +
        ` 经济舱 ${priceOf(f.cabins, 'economy')} 适老 ${f.elderScore}`,
    ),
  );
}

const elderRoom = (h: Hotel): RoomType | undefined =>
  [...h.roomTypes].filter((r) => r.elderFriendly && r.available).sort((a, b) => a.price - b.price)[0];

trains('广州', '北京', '2026-10-28');
trains('北京', '广州', '2026-11-01');
flights('北京', '广州', '2026-11-01');

const hotels = ds.searchHotels({ city: '北京' });
section(
  '酒店 北京',
  hotels.map((h) => {
    const r = elderRoom(h);
    return (
      `${h.id} ${h.name}（${h.areaName}）最低 ${h.lowestPrice} 适老房 ${r ? `${r.name} ${r.price}` : '无'}` +
      ` 适老 ${h.elderScore} [${h.elderTagNames.join('、')}]`
    );
  }),
);

for (const date of ['2026-10-29', '2026-10-26']) {
  section(
    `景点 北京 ${date}`,
    ds.searchAttractions({ city: '北京', date }).map((a) => {
      const o = a.onDate!;
      const hours = o.openHours ? `${o.openHours.open}-${o.openHours.close}` : '';
      const events = o.events.map((e) => `${e.name}${e.time}`).join('、');
      return (
        `${a.id} ${a.name} 适老 ${a.elderScore} 步行 ${a.walkLevel} 票 ${o.fullPrice}` +
        ` ${o.closed ? `closed（${o.closedReason}）` : `开放 ${hours}`}${events ? ` 活动 ${events}` : ''}`
      );
    }),
  );
}

for (const stationId of ['bj-west', 'gz-south', 'pkx']) {
  section(
    `服务 ${stationId}`,
    ds.listServices(stationId).map((s) => `${s.id} ${s.type} ${s.name} ${s.price} 元 提前 ${s.bookAheadHours} 小时`),
  );
}

trains('广州', '杭州', '2026-10-29');
section(
  '求助模板 rail',
  ds.listHelpPresets('rail').map((p) => `${p.id} [${p.scene}] ${p.label}`),
);
section(
  '常见问题 travelDay',
  ds.listFaq('travelDay').map((f) => `${f.id} [${f.when}] ${f.question}`),
);

const req = ds.getDemoStory().request;
section('演示故事 request', [
  `${req.packageType} ${req.origin}→${req.destination} ${req.departDate}～${req.returnDate} 预算 ${req.budget} 接站 ${req.pickup.type}`,
  `长辈：${req.elders.map((e) => `${e.title} ${e.age} 岁${e.isPrimary ? '（主联系人）' : ''}`).join('、')}`,
]);

// ---------------------------------------------------------------------------
// 价格核算（演示主线）
// ---------------------------------------------------------------------------

const ages = req.elders.map((e) => e.age).filter((a): a is number => a !== undefined);
const people = ages.length;
const nights = 4;
type Line = { item: string; unit: number; qty: number };

const outbound = ds
  .searchTrains({ from: 'gz-south', to: 'bj-west', date: '2026-10-28', earliestDepart: '09:00', latestArrive: '19:00' })
  .filter((t) => t.seatClasses.some((s) => s.code === 'first' && s.available))[0];
const ret = ds
  .searchFlights({ from: '北京', to: '广州', date: '2026-11-01', earliestDepart: '13:00' })
  .filter((f) => f.departTime <= '15:00' && f.cabins.some((c) => c.code === 'economy' && c.available))[0];
if (!outbound || !ret) {
  console.log('✗ 找不到符合条件的去程车次或返程航班');
  process.exit(1);
}

const attractionByName = (keyword: string) => {
  const a = d.attractions.find((x) => x.city === '北京' && x.name.includes(keyword));
  if (!a) throw new Error(`找不到景点 ${keyword}`);
  return a;
};
const ticketLines: Line[] = [];
for (const keyword of ['故宫', '天坛', '颐和园', '八达岭']) {
  const a = attractionByName(keyword);
  for (const age of ages) {
    ticketLines.push({ item: `门票 ${a.name}（${age} 岁）`, unit: ticketPriceFor(a, { date: '2026-10-29', age }), qty: 1 });
  }
}
const cable = attractionByName('八达岭').mobilityAids.find((m) => m.type === 'cableCar' && m.name.includes('北'));
const car = d.services.find((s) => s.stationId === 'bj-west' && s.type === 'car');
const gift = ds.getPackage('gift');
if (!cable || !car || !gift) {
  console.log('✗ 找不到八达岭北索道、北京西站接站专车或 gift 套餐');
  process.exit(1);
}

function total(hotel: Hotel): { lines: Line[]; sum: number } {
  const room = elderRoom(hotel);
  if (!room) throw new Error(`${hotel.name} 没有可订的适老房型`);
  const lines: Line[] = [
    { item: `去程 ${outbound!.id} ${outbound!.departTime}→${outbound!.arriveTime} 一等座`, unit: outbound!.seatClasses.find((s) => s.code === 'first')!.price, qty: people },
    { item: `返程 ${ret!.id} ${ret!.departTime}→${ret!.arriveTime} 经济舱`, unit: ret!.cabins.find((c) => c.code === 'economy')!.price, qty: people },
    { item: `酒店 ${hotel.name} ${room.name}（${nights} 晚 × 1 间）`, unit: room.price, qty: nights },
    ...ticketLines,
    { item: `${cable!.name}（${cable!.priceNote ?? ''}）`, unit: cable!.price, qty: people },
    { item: car!.name, unit: car!.price, qty: 1 },
    { item: `${gift!.name} AI 陪行服务费`, unit: gift!.aiServiceFee, qty: 1 },
  ];
  const sum = Math.round(lines.reduce((s, l) => s + l.unit * l.qty, 0) * 100) / 100;
  return { lines, sum };
}

function printTotal(title: string, hotel: Hotel): number {
  const { lines, sum } = total(hotel);
  const budget = req.budget ?? 0;
  console.log(`【${title}】`);
  for (const l of lines) console.log(`  ${l.item}：${l.unit} × ${l.qty} = ${Math.round(l.unit * l.qty * 100) / 100}`);
  const diff = Math.round((sum - budget) * 100) / 100;
  console.log(`  合计 ${sum} 元，预算 ${budget} 元，${diff > 0 ? `超出 ${diff}` : `结余 ${-diff}`} 元\n`);
  return sum;
}

// 主方案：适老评分最高的北京酒店；备选：另一家价格更低、仍有电梯和扶手浴室的酒店中适老评分最高的
const best = d.hotels.find((h) => h.id === hotels[0]!.id)!;
const bestRoomPrice = elderRoom(best)!.price;
const cheaper = hotels
  .filter((h) => h.id !== best.id && h.elderTags.includes('elevator') && h.elderTags.includes('grabBars'))
  .map((h) => d.hotels.find((x) => x.id === h.id)!)
  .filter((h) => (elderRoom(h)?.price ?? Infinity) < bestRoomPrice)[0];

printTotal(`价格核算：主方案（${best.name}）`, best);
if (cheaper) printTotal(`价格核算：换便宜酒店（${cheaper.name}，适老 ${cheaper.elderScore}）`, cheaper);
else console.log('✗ 找不到价格更低且有电梯和扶手浴室的备选酒店');
