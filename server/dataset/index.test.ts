import { describe, expect, it } from 'vitest';
import { createDataset, DatasetQueryError, ticketPriceFor } from './index';
import { makeRawDataset } from './test-fixture';

const ds = createDataset(makeRawDataset());
const WED = '2026-10-28';
const ids = (list: { id: string }[]) => list.map((x) => x.id);

describe('searchTrains', () => {
  it('按城市查询，按适老评分降序、价格升序、编号升序排序', () => {
    // G334 与 G80 评分相同、最低价相同，按编号的字符顺序 G334 在前
    expect(ids(ds.searchTrains({ from: '广州', to: '北京', date: WED }))).toEqual(['G334', 'G80', 'G66', 'D910']);
  });

  it('城市名、带“市”的城市名、站点编号和站名得到相同结果', () => {
    const byCity = ds.searchTrains({ from: '广州', to: '北京', date: WED });
    expect(ds.searchTrains({ from: 'gz-south', to: 'bj-west', date: WED })).toEqual(byCity);
    expect(ds.searchTrains({ from: '广州南站', to: '北京市', date: WED })).toEqual(byCity);
    expect(ds.searchTrains({ from: '广州', to: 'beijing', date: WED })).toEqual(byCity);
  });

  it('按开行规律过滤：G334 只在周三、周五开行', () => {
    expect(ids(ds.searchTrains({ from: '广州', to: '北京', date: '2026-10-29' }))).toEqual(['G80', 'G66', 'D910']);
  });

  it('按最早出发和最晚到达过滤，次日到达的车次晚于当天任何时刻', () => {
    expect(ids(ds.searchTrains({ from: '广州', to: '北京', date: WED, earliestDepart: '09:30' }))).toEqual(['G80', 'D910']);
    expect(ids(ds.searchTrains({ from: '广州', to: '北京', date: WED, latestArrive: '17:38' }))).toEqual(['G334', 'G80', 'G66']);
    expect(ids(ds.searchTrains({ from: '广州', to: '北京', date: WED, earliestDepart: '09:00', latestArrive: '17:30' }))).toEqual([
      'G334',
    ]);
  });

  it('返回具体日期的 ISO 出发和到达时间，跨天到达为次日', () => {
    const [g80] = ds.searchTrains({ from: '广州', to: '北京', date: WED, earliestDepart: '10:00', latestArrive: '18:00' });
    expect(g80).toMatchObject({
      mode: 'train',
      id: 'G80',
      departAt: '2026-10-28T10:00:00+08:00',
      arriveAt: '2026-10-28T17:38:00+08:00',
      from: { id: 'gz-south', name: '广州南站', city: '广州', kind: 'rail' },
      to: { id: 'bj-west', name: '北京西站' },
      lowestPrice: 862,
    });
    const d910 = ds.searchTrains({ from: '广州', to: '北京', date: '2026-10-31' }).find((t) => t.id === 'D910')!;
    expect(d910.departAt).toBe('2026-10-31T19:00:00+08:00');
    expect(d910.arriveAt).toBe('2026-11-01T07:00:00+08:00');
    // 二等座无票，最低价取有票的一等座
    expect(d910.lowestPrice).toBe(1200);
  });

  it('返程方向', () => {
    expect(ids(ds.searchTrains({ from: '北京', to: '广州', date: '2026-11-01' }))).toEqual(['G79']);
    expect(ds.searchTrains({ from: '杭州', to: '北京', date: WED })).toEqual([]);
  });

  it('相同参数多次查询结果和顺序完全一致', () => {
    const q = { from: '广州', to: '北京', date: WED };
    expect(ds.searchTrains(q)).toEqual(ds.searchTrains(q));
    expect(JSON.stringify(ds.searchTrains(q))).toBe(JSON.stringify(createDataset(makeRawDataset()).searchTrains(q)));
  });

  it('参数不对时抛出 DatasetQueryError', () => {
    expect(() => ds.searchTrains({ from: '上海', to: '北京', date: WED })).toThrow(DatasetQueryError);
    expect(() => ds.searchTrains({ from: '上海', to: '北京', date: WED })).toThrow(/可用的城市/);
    expect(() => ds.searchTrains({ from: '广州', to: '北京', date: '2026-10-32' })).toThrow(/YYYY-MM-DD/);
    expect(() => ds.searchTrains({ from: '广州', to: '北京', date: WED, earliestDepart: '9点' })).toThrow(/HH:mm/);
    expect(() => ds.searchTrains({ from: 'can', to: '北京', date: WED })).toThrow(/不是高铁站/);
  });
});

describe('searchFlights', () => {
  it('按城市查询并排序，带上航站楼', () => {
    const list = ds.searchFlights({ from: '北京', to: '广州', date: '2026-11-01' });
    expect(ids(list)).toEqual(['CZ3100', 'CZ3110', 'CA1351']);
    expect(list[1]).toMatchObject({
      mode: 'flight',
      airline: '中国南方航空',
      from: { id: 'pkx', terminal: 'T2', kind: 'airport' },
      to: { id: 'can', terminal: 'T2' },
      departAt: '2026-11-01T13:00:00+08:00',
      arriveAt: '2026-11-01T16:20:00+08:00',
      lowestPrice: 1300,
    });
  });

  it('按机场和时刻过滤', () => {
    expect(ids(ds.searchFlights({ from: 'pek', to: '广州', date: '2026-11-01' }))).toEqual(['CA1351']);
    expect(ids(ds.searchFlights({ from: '北京', to: '广州', date: '2026-11-01', earliestDepart: '12:00' }))).toEqual([
      'CZ3110',
      'CA1351',
    ]);
  });

  it('站点类型不对时报错', () => {
    expect(() => ds.searchFlights({ from: 'bj-west', to: '广州', date: WED })).toThrow(/不是机场/);
  });
});

describe('searchHotels', () => {
  it('同评分按最低可订房价升序', () => {
    const list = ds.searchHotels({ city: '北京' });
    expect(ids(list)).toEqual(['bj-hotel-b', 'bj-hotel-a', 'bj-hotel-c']);
    expect(list[0]).toMatchObject({ lowestPrice: 550, areaName: '西直门', elderTagNames: ['有电梯', '近火车站', '浴室有扶手'] });
    // 不可订的房型不计入最低价
    expect(list[2]!.lowestPrice).toBe(400);
  });

  it('按适老标签过滤，标签可以写代码或中文名', () => {
    expect(ids(ds.searchHotels({ city: '北京', tags: ['grabBars'] }))).toEqual(['bj-hotel-b', 'bj-hotel-a']);
    expect(ids(ds.searchHotels({ city: '北京', tags: ['grabBars', '无浴缸（淋浴）'] }))).toEqual(['bj-hotel-a']);
    expect(() => ds.searchHotels({ city: '北京', tags: ['有泳池'] })).toThrow(/不认识的适老标签/);
  });

  it('按每晚最高价过滤，只看可订的房型', () => {
    expect(ids(ds.searchHotels({ city: '北京', maxPricePerNight: 600 }))).toEqual(['bj-hotel-b', 'bj-hotel-c']);
    expect(ids(ds.searchHotels({ city: '北京', maxPricePerNight: 350 }))).toEqual([]);
  });

  it('nearStationId 附上到该站的车程，不过滤', () => {
    const list = ds.searchHotels({ city: '北京', nearStationId: 'bj-west' });
    expect(list).toHaveLength(3);
    expect(list.find((h) => h.id === 'bj-hotel-a')!.toStation).toEqual({ stationId: 'bj-west', mode: '打车', minutes: 25, cost: 35 });
    expect(list.find((h) => h.id === 'bj-hotel-b')!.toStation).toBeNull();
    expect(ds.searchHotels({ city: '北京' })[0]).not.toHaveProperty('toStation');
    expect(() => ds.searchHotels({ city: '北京', nearStationId: 'nowhere' })).toThrow(DatasetQueryError);
  });

  it('有车站但不是目的地的城市返回空列表，不认识的城市报错', () => {
    expect(ds.searchHotels({ city: '广州' })).toEqual([]);
    expect(() => ds.searchHotels({ city: '上海' })).toThrow(DatasetQueryError);
  });
});

describe('searchAttractions', () => {
  it('排序：同评分时门票便宜的在前', () => {
    expect(ids(ds.searchAttractions({ city: '北京' }))).toEqual(['bj-tiananmen', 'bj-palace-museum', 'bj-badaling']);
  });

  it('按最高步行强度过滤', () => {
    expect(ids(ds.searchAttractions({ city: '北京', maxWalkLevel: 'mid' }))).toEqual(['bj-tiananmen', 'bj-palace-museum']);
    expect(ids(ds.searchAttractions({ city: '北京', maxWalkLevel: 'low' }))).toEqual(['bj-tiananmen']);
    expect(() => ds.searchAttractions({ city: '北京', maxWalkLevel: 'easy' as never })).toThrow(/maxWalkLevel/);
  });

  it('闭馆日的景点保留在结果中并标出 closed', () => {
    const list = ds.searchAttractions({ city: '北京', date: '2026-10-26' });
    expect(ids(list)).toEqual(['bj-tiananmen', 'bj-palace-museum', 'bj-badaling']);
    const palace = list.find((a) => a.id === 'bj-palace-museum')!;
    expect(palace.onDate).toMatchObject({ date: '2026-10-26', weekday: 1, closed: true, openHours: null });
    expect(palace.onDate!.closedReason).toContain('周一闭馆');
    expect(list.find((a) => a.id === 'bj-tiananmen')!.onDate!.closed).toBe(false);
  });

  it('按日期给出当天的开放时间、淡旺季票价和特殊活动时刻', () => {
    const palaceOct = ds.searchAttractions({ city: '北京', date: WED }).find((a) => a.id === 'bj-palace-museum')!;
    expect(palaceOct.onDate).toMatchObject({ closed: false, fullPrice: 60, openHours: { close: '17:00' } });
    const palaceNov = ds.searchAttractions({ city: '北京', date: '2026-11-03' }).find((a) => a.id === 'bj-palace-museum')!;
    expect(palaceNov.onDate).toMatchObject({ closed: false, fullPrice: 40, openHours: { close: '16:30' } });

    const lowering = (date: string) => ds.searchAttractions({ city: '北京', date }).find((a) => a.id === 'bj-tiananmen')!.onDate!.events;
    expect(lowering(WED)).toEqual([expect.objectContaining({ name: '降旗仪式', time: '17:22' })]);
    expect(lowering('2026-10-27')[0]!.time).toBe('17:30');
    expect(lowering('2026-11-05')[0]!.time).toBe('17:00');
    expect(lowering('2026-12-05')).toEqual([]);
  });

  it('不带日期时没有 onDate', () => {
    expect(ds.searchAttractions({ city: '杭州' })[0]).not.toHaveProperty('onDate');
  });
});

describe('ticketPriceFor', () => {
  const palace = ds.getAttraction('bj-palace-museum')!;
  const badaling = ds.getAttraction('bj-badaling')!;

  it('按年龄取符合条件的最高一档老年人优惠', () => {
    expect(ticketPriceFor(palace, { date: WED, age: 66 })).toBe(30);
    expect(ticketPriceFor(palace, { date: '2026-11-03', age: 66 })).toBe(20);
    expect(ticketPriceFor(palace, { date: WED, age: 50 })).toBe(60);
    expect(ticketPriceFor(badaling, { age: 62 })).toBe(20);
    expect(ticketPriceFor(badaling, { age: 70 })).toBe(0);
    expect(ticketPriceFor(badaling)).toBe(40);
  });
});

describe('其他查询', () => {
  it('getWeather 支持带“市”的城市名，没有数据时为 undefined', () => {
    expect(ds.getWeather('北京市', WED)).toMatchObject({ weather: '晴', tempLow: 5 });
    expect(ds.getWeather('北京', '2026-12-01')).toBeUndefined();
    expect(() => ds.getWeather('上海', WED)).toThrow(DatasetQueryError);
  });

  it('listServices 按价格、编号排序，未知站点报错', () => {
    expect(ids(ds.listServices('pkx'))).toEqual(['pkx-priority', 'pkx-wheelchair']);
    expect(ids(ds.listServices('bj-west'))).toEqual(['bjw-car']);
    expect(() => ds.listServices('nowhere')).toThrow(DatasetQueryError);
  });

  it('listDestinations 按适老评分排序并带上代表景点和车站', () => {
    const list = ds.listDestinations();
    expect(ids(list)).toEqual(['beijing', 'hangzhou']);
    expect(list[0]!.featuredAttractions).toEqual([{ id: 'bj-palace-museum', name: '故宫博物院' }]);
    expect(ids(list[0]!.stations)).toEqual(['bj-west', 'pkx', 'pek']);
  });

  it('按编号获取，找不到时为 undefined', () => {
    expect(ds.getTrain('G80')?.trainModel).toBe('复兴号 CR400AF');
    expect(ds.getFlight('CA1351')?.fromAirportId).toBe('pek');
    expect(ds.getStation('bj-west')?.name).toBe('北京西站');
    expect(ds.getHotel('bj-hotel-a')?.areaId).toBe('bj-qianmen');
    expect(ds.getRoomType('bj-hotel-a', 'elder')?.price).toBe(760);
    expect(ds.getRoomType('bj-hotel-a', 'twin')).toBeUndefined();
    expect(ds.getService('bjw-car')?.car?.driverTitle).toBe('张师傅');
    expect(ds.getPackage('gift')?.aiServiceFee).toBe(199);
    expect(ds.getDestination('北京')?.id).toBe('beijing');
    expect(ds.getDestination('hangzhou')?.city).toBe('杭州');
    expect(ds.getDestination('广州')).toBeUndefined();
    expect(ds.getTrain('G1')).toBeUndefined();
    expect(ds.getStation('nowhere')).toBeUndefined();
  });

  it('listCities 列出出发地和目的地', () => {
    const cities = ds.listCities();
    expect(cities.map((c) => c.city)).toEqual(['北京', '广州', '杭州'].sort());
    const bj = cities.find((c) => c.city === '北京')!;
    expect(bj.isDestination).toBe(true);
    expect(ids(bj.airports)).toEqual(['pek', 'pkx']);
    expect(cities.find((c) => c.city === '广州')!.isDestination).toBe(false);
  });

  it('listHelpPresets 先列该场景的，再列通用的；listFaq 按场景和顺序', () => {
    expect(ids(ds.listHelpPresets('rail'))).toEqual(['rail-gate', 'any-toilet']);
    expect(ids(ds.listHelpPresets('hotel'))).toEqual(['any-toilet']);
    expect(ids(ds.listFaq('travelDay'))).toEqual(['faq-leave', 'faq-weather']);
    expect(ids(ds.listFaq('tourDay'))).toEqual(['faq-today', 'faq-weather']);
    expect(ids(ds.listFaq())).toEqual(['faq-leave', 'faq-today', 'faq-weather']);
  });

  it('查询结果不能修改数据集，修改后的再次查询不受影响', () => {
    const first = ds.searchTrains({ from: '广州', to: '北京', date: WED });
    expect(() => first[0]!.seatClasses.pop()).toThrow(TypeError);
    first.reverse();
    expect(ids(ds.searchTrains({ from: '广州', to: '北京', date: WED }))).toEqual(['G334', 'G80', 'G66', 'D910']);
  });
});
