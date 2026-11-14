// 演示数据集的 zod schema（设计文档组件 5）。
// - 每个 JSON 文件对应 DatasetSchema 的一个字段，见 DATASET_FILES。
// - 所有实体都用 strictObject：写错字段名会直接报错，避免数据悄悄失效。
// - 价格单位一律是“元”，时长单位一律是“分钟”，时刻是北京时间 'HH:mm'，日期是 'YYYY-MM-DD'。
// - 适老评分 elderScore 为 0～100 的整数，越高越适合长辈；查询结果按 适老评分降序 → 价格升序 → 编号升序 排序。
// - 交叉引用（车次引用的车站存在、服务引用的站点存在、编号不重复等）在 DatasetSchema 的 superRefine 中校验，
//   只有各条数据本身的格式都正确后才会执行。
import { z } from 'zod';
import { CARE_DIMENSIONS, type TripRequest } from '../../shared/types';
import { isValidDate, isValidIso, isValidTime, toMinutes, MINUTES_PER_DAY } from '../../shared/time';

// ---------------------------------------------------------------------------
// 基础类型
// ---------------------------------------------------------------------------

export const IdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, '编号只能包含字母、数字、-、_ 和 .，且以字母或数字开头')
  .describe('编号');
export const DateSchema = z.string().refine(isValidDate, '日期格式应为 YYYY-MM-DD').describe('日期 YYYY-MM-DD');
export const TimeSchema = z.string().refine(isValidTime, '时刻格式应为 HH:mm（00:00～23:59）').describe('北京时间 HH:mm');
export const IsoSchema = z
  .string()
  .refine(isValidIso, '时间格式应为带偏移的 ISO 字符串，如 2026-10-27T19:00:00+08:00')
  .describe('带 +08:00 偏移的 ISO 时间点');
export const PriceSchema = z.number().nonnegative().describe('价格，单位：元（演示数据）');
export const MinutesSchema = z.number().int().nonnegative().describe('时长，单位：分钟');
export const ElderScoreSchema = z.number().int().min(0).max(100).describe('适老评分 0～100，越高越适合长辈');
export const ElderScoreReasonSchema = z.string().min(1).describe('适老评分的理由，一两句话');
/** 1=周一 … 7=周日 */
export const WeekdaySchema = z.number().int().min(1).max(7).describe('星期几：1=周一 … 7=周日');
export const MonthSchema = z.number().int().min(1).max(12).describe('月份 1～12');
export const PhoneSchema = z.string().regex(/^\d{11}$/, '手机号应为 11 位数字').describe('手机号（虚构）');
/** 开行规律：每天，或只在指定的星期几开行 */
export const RunDaysSchema = z
  .union([z.literal('daily'), z.array(WeekdaySchema).min(1)])
  .describe('开行规律：daily 每天；或星期几的数组，如 [1,3,5] 表示周一、三、五');
export const WALK_LEVELS = ['low', 'mid', 'high'] as const;
export const WalkLevelSchema = z.enum(WALK_LEVELS).describe('步行强度：low 轻松 | mid 适中 | high 较累');

const nonEmpty = (description: string) => z.string().min(1).describe(description);
const textList = (description: string) => z.array(z.string().min(1)).default([]).describe(description);

/**
 * 模板占位符：车站和机场的陪行步骤提示、求助模板中可以使用的 {占位符}。
 * 行程卡编译器（任务 5.3）和求助卡服务（任务 6.4）负责填充；数据中出现不在此列表中的占位符会校验失败。
 */
export const TEMPLATE_PLACEHOLDERS = {
  elderTitles: '长辈称呼，如 爸妈、妈妈',
  childTitle: '子女称呼，如 女儿',
  dialectName: '长辈会讲的方言，如 粤语',
  destination: '目的地城市，如 北京',
  trainNo: '车次号，如 G80',
  flightNo: '航班号，如 CZ3108',
  departTime: '出发时刻 HH:mm',
  arriveTime: '到达时刻 HH:mm（晚点时为新的预计到达时刻）',
  leaveTime: '建议出门时刻 HH:mm',
  seatClass: '席别或舱位，如 一等座',
  coach: '车厢号，如 3',
  seat: '座位号，如 6C',
  gate: '检票口或登机口；数据中没有时填“看大屏”',
  terminal: '航站楼，如 T2',
  stationName: '本站（本机场）名称',
  serviceName: '在本站预约的服务名称，如 重点旅客进站引导',
  serviceMeetPoint: '预约服务的集合地点',
  pickupName: '接站人称呼，如 张师傅',
  pickupPoint: '接站点',
  pickupTime: '接站时刻 HH:mm',
  carPlate: '接站专车车牌',
  hotelName: '酒店名称',
  attractionName: '景点名称',
} as const;
export type TemplatePlaceholder = keyof typeof TEMPLATE_PLACEHOLDERS;

const PLACEHOLDER_RE = /\{([^{}]*)\}/g;

/** 找出模板中不认识的占位符 */
export function unknownPlaceholders(template: string): string[] {
  const bad: string[] = [];
  for (const m of template.matchAll(PLACEHOLDER_RE)) {
    const name = m[1]!;
    if (!(name in TEMPLATE_PLACEHOLDERS)) bad.push(`{${name}}`);
  }
  return bad;
}

const TemplateSchema = (description: string) =>
  z
    .string()
    .min(1)
    .superRefine((s, ctx) => {
      const bad = unknownPlaceholders(s);
      if (bad.length > 0) {
        ctx.addIssue({
          code: 'custom',
          message: `模板中有不认识的占位符 ${bad.join('、')}，可用的占位符：${Object.keys(TEMPLATE_PLACEHOLDERS).join('、')}`,
        });
      }
    })
    .describe(description);

const elderScoreFields = {
  elderScore: ElderScoreSchema,
  elderScoreReason: ElderScoreReasonSchema,
};

// ---------------------------------------------------------------------------
// 套餐 packages.json
// ---------------------------------------------------------------------------

export const PACKAGE_IDS = ['gift', 'visit'] as const;

export const PackageSchema = z.strictObject({
  id: z.enum(PACKAGE_IDS).describe('gift 孝心旅行 | visit 探亲出行'),
  name: nonEmpty('套餐名称，如 孝心旅行'),
  slogan: nonEmpty('一句话卖点'),
  scenes: z.array(z.string().min(1)).min(1).describe('适用场景，如 结婚纪念日送爸妈出去玩'),
  includes: z.array(z.string().min(1)).min(1).describe('包含内容，如 往返高铁或飞机、接站专车、适老酒店'),
  optionalAddons: textList('可按需加入的内容，如 探亲出行可加酒店和游玩安排'),
  startingPrice: PriceSchema.describe('起价（元/单，演示数据）'),
  startingPriceNote: z.string().min(1).optional().describe('起价说明，如 2 位长辈、广州往返北京 5 天 4 晚起'),
  aiServiceFee: PriceSchema.describe('AI 陪行服务费（元/单），作为分项计入合计'),
  aiCapabilities: z
    .array(z.strictObject({ name: nonEmpty('能力名称，如 方言问答'), description: nonEmpty('一句话说明') }))
    .min(1)
    .describe('AI 陪行包含的能力：行程规划、行程卡、方言问答、行前提醒、乘车当天陪行、每日行程提醒、求助卡、子女看护'),
});
export type Package = z.infer<typeof PackageSchema>;

// ---------------------------------------------------------------------------
// 目的地 destinations.json
// ---------------------------------------------------------------------------

export const HotelAreaSchema = z.strictObject({
  id: IdSchema.describe('片区编号，全数据集唯一，如 bj-qianmen；酒店的 areaId、景点交通建议的 fromAreaId 引用它'),
  name: nonEmpty('片区名称，如 前门·天安门'),
  description: nonEmpty('片区特点（对长辈友好的地方），如 离天安门和故宫近，打车 10 分钟'),
});
export type HotelArea = z.infer<typeof HotelAreaSchema>;

export const DestinationSchema = z.strictObject({
  id: IdSchema.describe('目的地编号，如 beijing'),
  city: nonEmpty('城市名，与车站、酒店、景点、天气中的 city 一致，如 北京'),
  summary: nonEmpty('一句话介绍'),
  elderReasons: z.array(z.string().min(1)).min(1).describe('推荐理由：适合长辈的点'),
  bestSeasons: nonEmpty('最佳季节，如 春季 4～5 月、秋季 9～10 月'),
  suggestedDays: z.number().int().positive().describe('建议游玩天数（含往返）'),
  cautions: textList('需要注意的地方，如 秋冬干燥、早晚温差大'),
  featuredAttractionIds: z.array(IdSchema).default([]).describe('代表景点编号，引用 attractions.json'),
  railStationIds: z.array(IdSchema).default([]).describe('该城市的高铁站编号，引用 stations.json（kind=rail）'),
  airportIds: z.array(IdSchema).default([]).describe('该城市的机场编号，引用 stations.json（kind=airport）'),
  hotelAreas: z.array(HotelAreaSchema).min(1).describe('该城市的酒店片区'),
  ...elderScoreFields,
});
export type Destination = z.infer<typeof DestinationSchema>;

// ---------------------------------------------------------------------------
// 车次 trains.json（按每天运行的时刻表，不按具体日期）
// ---------------------------------------------------------------------------

export const TRAIN_SEAT_CODES = ['second', 'first', 'business'] as const;
export type TrainSeatCode = (typeof TRAIN_SEAT_CODES)[number];
export const TRAIN_SEAT_NAMES: Record<TrainSeatCode, string> = { second: '二等座', first: '一等座', business: '商务座' };

const SeatLetter = z.string().regex(/^[A-F]$/, '座位字母应为 A～F 之一');

export const TrainSeatClassSchema = z.strictObject({
  code: z.enum(TRAIN_SEAT_CODES).describe('席别代码：second 二等座 | first 一等座 | business 商务座；方案中的 seatClass 使用它'),
  name: nonEmpty('席别名称，如 一等座'),
  price: PriceSchema.describe('票价（元/人，成人全价票）'),
  layout: nonEmpty('座位布局，如 2+2、3+2、1+2'),
  aisleSeats: z.array(SeatLetter).min(1).describe('靠过道的座位字母，如 一等座 ["C","D"]'),
  windowSeats: z.array(SeatLetter).default([]).describe('靠窗的座位字母，如 一等座 ["A","F"]'),
  nearToiletNote: nonEmpty('离卫生间近的车厢和排数说明，如 一等座在 2 号车厢，卫生间在车厢两端，选 1 排或 13 排最近'),
  available: z.boolean().describe('是否有余票'),
  remaining: z.number().int().nonnegative().optional().describe('余票张数（可不填）'),
});
export type TrainSeatClass = z.infer<typeof TrainSeatClassSchema>;

function checkDuration(
  v: { departTime: string; arriveTime: string; arriveDayOffset: number; durationMin: number },
  ctx: { addIssue: (issue: { code: 'custom'; message: string; path?: PropertyKey[] }) => void },
): void {
  const expected = v.arriveDayOffset * MINUTES_PER_DAY + toMinutes(v.arriveTime) - toMinutes(v.departTime);
  if (expected <= 0) {
    ctx.addIssue({ code: 'custom', path: ['arriveDayOffset'], message: '到达时刻早于出发时刻，跨天时请把 arriveDayOffset 设为 1' });
  } else if (expected !== v.durationMin) {
    ctx.addIssue({
      code: 'custom',
      path: ['durationMin'],
      message: `历时应为 ${expected} 分钟（按出发 ${v.departTime}、到达 ${v.arriveTime}、跨 ${v.arriveDayOffset} 天计算），当前为 ${v.durationMin}`,
    });
  }
}

function checkUniqueCodes(
  list: { code: string }[],
  field: string,
  ctx: { addIssue: (issue: { code: 'custom'; message: string; path?: PropertyKey[] }) => void },
): void {
  const seen = new Set<string>();
  list.forEach((item, i) => {
    if (seen.has(item.code)) ctx.addIssue({ code: 'custom', path: [field, i, 'code'], message: `${item.code} 重复` });
    seen.add(item.code);
  });
}

export const TrainSchema = z
  .strictObject({
    id: z.string().regex(/^[A-Z]\d{1,5}$/, '车次号应为大写字母加数字，如 G80').describe('车次号，即编号，如 G80'),
    trainModel: nonEmpty('车型，如 复兴号 CR400AF'),
    fromStationId: IdSchema.describe('出发站编号，引用 stations.json（kind=rail）'),
    toStationId: IdSchema.describe('到达站编号，引用 stations.json（kind=rail）'),
    departTime: TimeSchema.describe('出发时刻 HH:mm'),
    arriveTime: TimeSchema.describe('到达时刻 HH:mm'),
    arriveDayOffset: z.number().int().min(0).max(1).default(0).describe('跨天数：当天到达为 0，次日到达为 1'),
    durationMin: z.number().int().positive().describe('历时（分钟），必须与出发、到达时刻一致'),
    stops: z
      .strictObject({
        count: z.number().int().nonnegative().describe('中途经停站数量（不含起止站）'),
        major: textList('主要经停站名称，如 长沙南、武汉、郑州东'),
      })
      .describe('经停信息'),
    runDays: RunDaysSchema.default('daily'),
    seatClasses: z.array(TrainSeatClassSchema).min(1).describe('席别列表'),
    hasDiningCar: z.boolean().describe('是否有餐车'),
    ...elderScoreFields,
    notes: textList('其他说明，如 全程只停 2 站'),
  })
  .superRefine((v, ctx) => {
    checkDuration(v, ctx);
    checkUniqueCodes(v.seatClasses, 'seatClasses', ctx);
    if (v.fromStationId === v.toStationId) {
      ctx.addIssue({ code: 'custom', path: ['toStationId'], message: '出发站和到达站不能相同' });
    }
  });
export type Train = z.infer<typeof TrainSchema>;

// ---------------------------------------------------------------------------
// 航班 flights.json（按每天运行的时刻表）
// ---------------------------------------------------------------------------

export const FLIGHT_CABIN_CODES = ['economy', 'premiumEconomy', 'business', 'first'] as const;
export type FlightCabinCode = (typeof FLIGHT_CABIN_CODES)[number];
export const FLIGHT_CABIN_NAMES: Record<FlightCabinCode, string> = {
  economy: '经济舱',
  premiumEconomy: '超级经济舱',
  business: '公务舱',
  first: '头等舱',
};

export const FlightCabinSchema = z.strictObject({
  code: z
    .enum(FLIGHT_CABIN_CODES)
    .describe('舱位代码：economy 经济舱 | premiumEconomy 超级经济舱 | business 公务舱 | first 头等舱；方案中的 seatClass 使用它'),
  name: nonEmpty('舱位名称，如 经济舱'),
  price: PriceSchema.describe('票价（元/人，含机场建设费和燃油附加费）'),
  baggage: z
    .strictObject({
      checkedKg: z.number().nonnegative().describe('免费托运行李额（公斤）'),
      carryOnKg: z.number().nonnegative().describe('手提行李额（公斤）'),
      note: z.string().min(1).optional().describe('补充说明，如 托运 1 件不超过 23 公斤'),
    })
    .describe('行李额'),
  available: z.boolean().describe('是否有余票'),
  remaining: z.number().int().nonnegative().optional().describe('余票张数（可不填）'),
});
export type FlightCabin = z.infer<typeof FlightCabinSchema>;

export const FlightSchema = z
  .strictObject({
    id: z.string().regex(/^[A-Z0-9]{2}\d{1,4}$/, '航班号应为两位航司代码加数字，如 CZ3108').describe('航班号，即编号，如 CZ3108'),
    airline: nonEmpty('航空公司，如 中国南方航空'),
    airlineCode: z.string().regex(/^[A-Z0-9]{2}$/, '航司代码应为两位，如 CZ').describe('航司两字代码，如 CZ'),
    aircraft: nonEmpty('机型，如 空客 A350-900'),
    fromAirportId: IdSchema.describe('出发机场编号，引用 stations.json（kind=airport）'),
    fromTerminal: nonEmpty('出发航站楼，如 T2'),
    toAirportId: IdSchema.describe('到达机场编号，引用 stations.json（kind=airport）'),
    toTerminal: nonEmpty('到达航站楼，如 T2'),
    departTime: TimeSchema.describe('起飞时刻 HH:mm'),
    arriveTime: TimeSchema.describe('到达时刻 HH:mm'),
    arriveDayOffset: z.number().int().min(0).max(1).default(0).describe('跨天数：当天到达为 0，次日到达为 1'),
    durationMin: z.number().int().positive().describe('飞行历时（分钟），必须与起飞、到达时刻一致'),
    runDays: RunDaysSchema.default('daily'),
    cabins: z.array(FlightCabinSchema).min(1).describe('舱位列表'),
    jetBridge: z.boolean().describe('是否通常停靠廊桥（不用坐摆渡车、不用爬舷梯）'),
    onTimeRate: z.number().min(0).max(100).describe('近期准点率（%），如 92'),
    meal: z.string().min(1).optional().describe('餐食说明，如 提供简餐'),
    ...elderScoreFields,
    notes: textList('其他说明'),
  })
  .superRefine((v, ctx) => {
    checkDuration(v, ctx);
    checkUniqueCodes(v.cabins, 'cabins', ctx);
    if (!v.id.startsWith(v.airlineCode)) {
      ctx.addIssue({ code: 'custom', path: ['id'], message: `航班号 ${v.id} 应以航司代码 ${v.airlineCode} 开头` });
    }
    if (v.fromAirportId === v.toAirportId) {
      ctx.addIssue({ code: 'custom', path: ['toAirportId'], message: '出发机场和到达机场不能相同' });
    }
  });
export type Flight = z.infer<typeof FlightSchema>;

// ---------------------------------------------------------------------------
// 车站和机场 stations.json
// ---------------------------------------------------------------------------

/** 高铁陪行 6 步：出门、进站、检票、上车、到站、出站 */
export const RAIL_STEP_KEYS = ['leave', 'enter', 'gate', 'board', 'arrive', 'exit'] as const;
/** 飞机陪行 6 步：出门、值机托运、安检、登机、落地、取行李出站 */
export const FLIGHT_STEP_KEYS = ['leave', 'checkin', 'security', 'board', 'land', 'exit'] as const;
export const STEP_KEYS_BY_KIND = { rail: RAIL_STEP_KEYS, airport: FLIGHT_STEP_KEYS } as const;
export const STEP_TITLES: Record<StepKey, string> = {
  leave: '出门',
  enter: '进站',
  gate: '检票',
  board: '上车',
  arrive: '到站',
  exit: '出站',
  checkin: '值机托运',
  security: '安检',
  land: '落地',
};
export const ALL_STEP_KEYS = ['leave', 'enter', 'gate', 'board', 'arrive', 'exit', 'checkin', 'security', 'land'] as const;
export type StepKey = (typeof ALL_STEP_KEYS)[number];
export const StepKeySchema = z.enum(ALL_STEP_KEYS);

export const STATION_KINDS = ['rail', 'airport'] as const;
export type StationKind = (typeof STATION_KINDS)[number];

export const PICKUP_POINT_KINDS = ['rideHailing', 'taxi', 'metro', 'bus', 'carService', 'meetPoint'] as const;

export const PickupPointSchema = z.strictObject({
  kind: z
    .enum(PICKUP_POINT_KINDS)
    .describe('rideHailing 网约车上车点 | taxi 出租车 | metro 地铁 | bus 公交 | carService 预约专车 | meetPoint 接人等候点'),
  name: nonEmpty('名称，如 网约车上车点'),
  location: nonEmpty('位置说明，如 北出站口出来右转，地下二层 P2 停车场'),
  walkMin: MinutesSchema.describe('从出站口走过去大约几分钟'),
  note: z.string().min(1).optional().describe('补充说明，如 有直梯直达'),
});
export type PickupPoint = z.infer<typeof PickupPointSchema>;

export const StationSchema = z
  .strictObject({
    id: IdSchema.describe('站点编号，如 gz-south、bj-west、pkx'),
    kind: z.enum(STATION_KINDS).describe('rail 高铁站 | airport 机场'),
    name: nonEmpty('名称，如 广州南站、北京大兴国际机场'),
    city: nonEmpty('所在城市，如 广州'),
    code: z.string().min(1).optional().describe('车站电报码或机场三字码，如 IZQ、PKX'),
    address: nonEmpty('地址'),
    access: nonEmpty('怎么到站，如 地铁 2 号线、7 号线广州南站站直达'),
    entrance: nonEmpty('进站口（高铁）或出发层（机场）的说明'),
    security: nonEmpty('安检说明，如 进站口即安检，身份证刷闸机，带药品可以过安检'),
    waitingArea: nonEmpty('候车区（高铁）或值机区（机场）的说明'),
    gates: nonEmpty('检票口规则（高铁，如 按车次在 3 楼 A/B 区检票，看大屏）或登机口区域（机场）'),
    priorityService: z
      .strictObject({
        name: nonEmpty('名称，如 重点旅客服务台、爱心服务台'),
        location: nonEmpty('位置'),
        hours: z.string().min(1).optional().describe('服务时间，如 06:00～23:00'),
        phone: z.string().min(1).optional().describe('服务电话（虚构或公开的客服号）'),
        note: z.string().min(1).optional().describe('补充说明'),
      })
      .describe('重点旅客服务台或爱心服务台'),
    elevators: nonEmpty('电梯和扶梯说明'),
    accessibleRoute: nonEmpty('无障碍通道说明'),
    toilets: nonEmpty('卫生间（含无障碍卫生间）说明'),
    exit: nonEmpty('出站口（高铁）或到达层（机场）的说明'),
    pickupPoints: z.array(PickupPointSchema).min(1).describe('接站点：网约车上车点、出租车、地铁等'),
    terminals: z
      .array(
        z.strictObject({
          name: nonEmpty('航站楼，如 T2'),
          airlines: textList('在该航站楼运营的主要航司'),
          note: z.string().min(1).optional(),
        }),
      )
      .default([])
      .describe('机场的航站楼（高铁站不填）'),
    stepHints: z
      .partialRecord(StepKeySchema, TemplateSchema('普通话短句模板'))
      .describe(
        '各陪行步骤的提示素材（普通话短句模板，可带 {占位符}）。高铁站必须且只能有 leave/enter/gate/board/arrive/exit；' +
          '机场必须且只能有 leave/checkin/security/board/land/exit。本站作为出发站时用前 4 步，作为到达站时用后 2 步。',
      ),
    notes: textList('其他说明'),
  })
  .superRefine((v, ctx) => {
    const expected: readonly string[] = STEP_KEYS_BY_KIND[v.kind];
    const actual = Object.keys(v.stepHints);
    const missing = expected.filter((k) => !actual.includes(k));
    const extra = actual.filter((k) => !expected.includes(k));
    if (missing.length > 0) {
      ctx.addIssue({ code: 'custom', path: ['stepHints'], message: `缺少步骤 ${missing.join('、')}` });
    }
    if (extra.length > 0) {
      const kindName = v.kind === 'rail' ? '高铁站' : '机场';
      ctx.addIssue({ code: 'custom', path: ['stepHints'], message: `${kindName}不应有步骤 ${extra.join('、')}` });
    }
    if (v.kind === 'rail' && v.terminals.length > 0) {
      ctx.addIssue({ code: 'custom', path: ['terminals'], message: '高铁站不填航站楼' });
    }
  });
export type Station = z.infer<typeof StationSchema>;

// ---------------------------------------------------------------------------
// 车站和机场服务 services.json
// ---------------------------------------------------------------------------

export const SERVICE_TYPES = ['guide', 'wheelchair', 'luggage', 'priority', 'car'] as const;
export type ServiceType = (typeof SERVICE_TYPES)[number];
export const SERVICE_TYPE_NAMES: Record<ServiceType, string> = {
  guide: '进站引导',
  wheelchair: '轮椅',
  luggage: '行李协助',
  priority: '爱心通道',
  car: '接站专车',
};

export const CarInfoSchema = z.strictObject({
  vehicle: nonEmpty('车型，如 别克 GL8 商务车'),
  seats: z.number().int().positive().describe('座位数'),
  driverTitle: nonEmpty('司机称呼，如 张师傅'),
  driverPhone: PhoneSchema.describe('司机手机号（虚构）'),
  plate: nonEmpty('车牌（虚构），如 京A·D2X58'),
  pickupPoint: nonEmpty('上车点，如 北京西站北出站口 P2 停车场网约车上车点'),
  freeWaitMin: MinutesSchema.default(60).describe('免费等待时长（分钟）'),
});
export type CarInfo = z.infer<typeof CarInfoSchema>;

export const ServiceSchema = z
  .strictObject({
    id: IdSchema.describe('服务编号，如 bjw-car'),
    stationId: IdSchema.describe('所属站点编号，引用 stations.json'),
    type: z.enum(SERVICE_TYPES).describe('guide 进站引导 | wheelchair 轮椅 | luggage 行李协助 | priority 爱心通道 | car 接站专车'),
    name: nonEmpty('名称，如 重点旅客进站引导'),
    meetPoint: nonEmpty('集合地点，如 东进站口重点旅客服务台'),
    price: PriceSchema.describe('价格（元/次，免费为 0）；接站专车为整车价格'),
    bookAheadHours: z.number().nonnegative().describe('需要提前多少小时预约'),
    bookingChannel: nonEmpty('预约方式，如 12306 App 重点旅客预约、航司客服 95539'),
    description: nonEmpty('服务内容说明'),
    car: CarInfoSchema.optional().describe('接站专车的车辆和司机信息（type=car 时必填，其他类型不填）'),
  })
  .superRefine((v, ctx) => {
    if (v.type === 'car' && !v.car) ctx.addIssue({ code: 'custom', path: ['car'], message: '接站专车必须填写 car' });
    if (v.type !== 'car' && v.car) ctx.addIssue({ code: 'custom', path: ['car'], message: '只有接站专车才填写 car' });
  });
export type Service = z.infer<typeof ServiceSchema>;

// ---------------------------------------------------------------------------
// 酒店 hotels.json
// ---------------------------------------------------------------------------

export const HOTEL_ELDER_TAGS = [
  'elevator',
  'lowFloor',
  'grabBars',
  'noBathtub',
  'accessibleRoom',
  'quiet',
  'nearMetro',
  'nearStation',
  'frontDesk24h',
  'roomService',
  'breakfast',
  'wheelchairLoan',
  'medicalNearby',
] as const;
export type HotelElderTag = (typeof HOTEL_ELDER_TAGS)[number];
export const HOTEL_ELDER_TAG_NAMES: Record<HotelElderTag, string> = {
  elevator: '有电梯',
  lowFloor: '低楼层可选',
  grabBars: '浴室有扶手',
  noBathtub: '无浴缸（淋浴）',
  accessibleRoom: '有无障碍客房',
  quiet: '安静',
  nearMetro: '近地铁',
  nearStation: '近火车站',
  frontDesk24h: '24 小时前台',
  roomService: '送餐服务',
  breakfast: '含早餐',
  wheelchairLoan: '可借轮椅',
  medicalNearby: '附近有医院或药店',
};

export const RoomTypeSchema = z.strictObject({
  id: IdSchema.describe('房型编号，在同一家酒店内唯一，如 twin-elder'),
  name: nonEmpty('房型名称，如 适老双床房'),
  bed: nonEmpty('床型，如 两张 1.35 米床'),
  areaSqm: z.number().positive().describe('面积（平方米）'),
  price: PriceSchema.describe('每晚价格（元/间，平日常见价）'),
  maxGuests: z.number().int().positive().default(2).describe('最多入住人数'),
  elderFriendly: z.boolean().describe('是否适老房型（扶手、防滑、无浴缸、夜灯等）'),
  breakfastIncluded: z.boolean().describe('是否含早餐'),
  features: textList('房型特点，如 淋浴带扶手和浴凳、低楼层、夜灯'),
  available: z.boolean().default(true).describe('是否可订'),
});
export type RoomType = z.infer<typeof RoomTypeSchema>;

export const HotelSchema = z
  .strictObject({
    id: IdSchema.describe('酒店编号，如 bj-hotel-qianmen-atour'),
    name: nonEmpty('酒店名称'),
    brand: nonEmpty('品牌，如 亚朵、全季、北京饭店'),
    grade: nonEmpty('档次，如 舒适型、高档型、豪华型'),
    stars: z.number().int().min(1).max(5).optional().describe('挂牌星级（没有就不填）'),
    city: nonEmpty('城市，必须是 destinations.json 中的城市'),
    areaId: IdSchema.describe('所在片区编号，引用该城市目的地的 hotelAreas'),
    address: nonEmpty('地址（真实街道）'),
    metro: z
      .strictObject({
        line: nonEmpty('线路，如 地铁 2 号线'),
        station: nonEmpty('站名，如 前门站'),
        exit: z.string().min(1).optional().describe('出口，如 B 口'),
        walkMin: MinutesSchema.describe('步行分钟'),
      })
      .describe('最近的地铁站'),
    transfers: z
      .array(
        z.strictObject({
          toStationId: IdSchema.describe('车站或机场编号，引用 stations.json'),
          mode: nonEmpty('方式，如 打车、接站专车、地铁'),
          minutes: MinutesSchema.describe('大约用时（分钟）'),
          cost: PriceSchema.describe('大约费用（元，打车为整车）'),
        }),
      )
      .default([])
      .describe('到各车站和机场的车程'),
    elderTags: z.array(z.enum(HOTEL_ELDER_TAGS)).default([]).describe(`适老设施标签：${HOTEL_ELDER_TAGS.join(' | ')}`),
    facilities: textList('其他设施，如 洗衣房、行李寄存'),
    rating: z.number().min(0).max(5).describe('用户评分（5 分制），如 4.7'),
    checkInTime: TimeSchema.default('14:00').describe('入住时间'),
    checkOutTime: TimeSchema.default('12:00').describe('退房时间'),
    roomTypes: z.array(RoomTypeSchema).min(1).describe('房型列表'),
    ...elderScoreFields,
    notes: textList('其他说明'),
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.roomTypes.forEach((r, i) => {
      if (seen.has(r.id)) ctx.addIssue({ code: 'custom', path: ['roomTypes', i, 'id'], message: `房型编号 ${r.id} 重复` });
      seen.add(r.id);
    });
    const tags = new Set<string>();
    v.elderTags.forEach((t, i) => {
      if (tags.has(t)) ctx.addIssue({ code: 'custom', path: ['elderTags', i], message: `标签 ${t} 重复` });
      tags.add(t);
    });
  });
export type Hotel = z.infer<typeof HotelSchema>;

// ---------------------------------------------------------------------------
// 景点 attractions.json
// ---------------------------------------------------------------------------

export const SeniorDiscountSchema = z
  .strictObject({
    minAge: z.number().int().min(50).max(100).describe('起始年龄（周岁），如 60、65'),
    discount: z.enum(['half', 'free', 'fixed']).describe('half 半价 | free 免票 | fixed 固定价格（填 fixedPrice）'),
    fixedPrice: PriceSchema.optional().describe('discount=fixed 时的价格（元/人）'),
    note: nonEmpty('说明，如 凭身份证购票，60 周岁以上半价'),
  })
  .superRefine((v, ctx) => {
    if (v.discount === 'fixed' && v.fixedPrice === undefined) {
      ctx.addIssue({ code: 'custom', path: ['fixedPrice'], message: 'discount=fixed 时必须填写 fixedPrice' });
    }
  });
export type SeniorDiscount = z.infer<typeof SeniorDiscountSchema>;

export const TicketSchema = z
  .strictObject({
    fullPrice: PriceSchema.describe('全价门票（元/人）；分淡旺季时填旺季价。排序使用这个价格'),
    seasons: z
      .array(
        z.strictObject({
          label: nonEmpty('如 旺季（4月1日～10月31日）'),
          months: z.array(MonthSchema).min(1).describe('适用月份'),
          fullPrice: PriceSchema.describe('该季节的全价（元/人）'),
        }),
      )
      .default([])
      .describe('淡旺季票价（没有淡旺季就不填）'),
    senior: z
      .array(SeniorDiscountSchema)
      .default([])
      .describe('老年人优惠；按 60 和 65 周岁分档时各写一条，计算时取符合年龄的最高一档'),
    note: z.string().min(1).optional().describe('补充说明，如 珍宝馆、钟表馆另购 10 元'),
  })
  .superRefine((v, ctx) => {
    const months = new Set<number>();
    v.seasons.forEach((s, i) =>
      s.months.forEach((m) => {
        if (months.has(m)) ctx.addIssue({ code: 'custom', path: ['seasons', i, 'months'], message: `${m} 月出现在多个季节中` });
        months.add(m);
      }),
    );
  });
export type Ticket = z.infer<typeof TicketSchema>;

export const OpenHoursSchema = z.strictObject({
  label: z.string().min(1).optional().describe('如 旺季、淡季'),
  months: z.array(MonthSchema).min(1).optional().describe('适用月份，不填表示全年'),
  open: TimeSchema.describe('开门时刻'),
  close: TimeSchema.describe('关门时刻'),
  lastEntry: TimeSchema.optional().describe('最晚入园（停止检票）时刻'),
});
export type OpenHours = z.infer<typeof OpenHoursSchema>;

export const MOBILITY_AID_TYPES = ['cableCar', 'shuttle', 'electricCart', 'wheelchair', 'boat', 'elevator', 'other'] as const;
export type MobilityAidType = (typeof MOBILITY_AID_TYPES)[number];

export const MobilityAidSchema = z.strictObject({
  type: z
    .enum(MOBILITY_AID_TYPES)
    .describe('cableCar 缆车 | shuttle 观光车或摆渡车 | electricCart 电瓶车 | wheelchair 轮椅租借 | boat 游船 | elevator 直梯 | other 其他'),
  name: nonEmpty('名称，如 八达岭北索道'),
  price: PriceSchema.describe('价格（元/人；轮椅为元/次，免费为 0），单程或往返见 priceNote'),
  priceNote: z.string().min(1).optional().describe('价格说明，如 往返 140 元、单程 100 元'),
  note: nonEmpty('说明，如 从北二楼附近上下，基本不用爬台阶'),
});
export type MobilityAid = z.infer<typeof MobilityAidSchema>;

export const SpecialEventSchema = z.strictObject({
  name: nonEmpty('活动名称，如 降旗仪式'),
  description: nonEmpty('说明，如 在天安门广场国旗杆下，日落时降旗，提前 30 分钟到'),
  location: z.string().min(1).optional().describe('地点'),
  schedule: z
    .array(
      z
        .strictObject({
          date: DateSchema.optional().describe('具体日期（优先使用）'),
          months: z.array(MonthSchema).min(1).optional().describe('适用月份（没有具体日期时使用）'),
          time: TimeSchema.describe('活动时刻'),
          note: z.string().min(1).optional(),
        })
        .superRefine((v, ctx) => {
          if (!v.date && !v.months) ctx.addIssue({ code: 'custom', message: '每条时间安排要填 date 或 months' });
        }),
    )
    .min(1)
    .describe('时间安排：先按具体日期匹配，再按月份匹配'),
});
export type SpecialEvent = z.infer<typeof SpecialEventSchema>;

export const LocalTransportSchema = z.strictObject({
  fromAreaId: IdSchema.describe('出发的酒店片区编号，引用目的地的 hotelAreas'),
  mode: nonEmpty('方式，如 打车、地铁 1 号线、公交'),
  minutes: MinutesSchema.describe('大约用时（分钟）'),
  cost: PriceSchema.describe('大约费用（元；打车为整车，公共交通为每人）'),
  note: z.string().min(1).optional().describe('说明，如 在酒店门口打车到东华门下车'),
});
export type LocalTransport = z.infer<typeof LocalTransportSchema>;

export const AttractionSchema = z.strictObject({
  id: IdSchema.describe('景点编号，如 bj-palace-museum'),
  name: nonEmpty('名称，如 故宫博物院'),
  city: nonEmpty('城市，必须是 destinations.json 中的城市'),
  area: nonEmpty('所在片区，如 东城区·天安门'),
  description: nonEmpty('一句话介绍'),
  ticket: TicketSchema.describe('门票'),
  reservation: z
    .strictObject({
      required: z.boolean().describe('是否需要预约'),
      channel: nonEmpty('预约方式，如 故宫博物院官网或微信小程序实名预约'),
      aheadDays: z.number().int().nonnegative().optional().describe('最早可提前几天预约'),
      note: z.string().min(1).optional(),
    })
    .describe('预约方式'),
  openHours: z.array(OpenHoursSchema).min(1).describe('开放时间，可按淡旺季分多条'),
  closedWeekdays: z.array(WeekdaySchema).default([]).describe('每周闭馆日（1=周一 … 7=周日），如 故宫 [1]'),
  closedNote: z.string().min(1).optional().describe('闭馆说明，如 逢法定节假日照常开放'),
  entryMethod: nonEmpty('入园方式，如 刷身份证入园'),
  entrance: nonEmpty('推荐的入口和出口，如 午门（南门）进，神武门（北门）出'),
  suggestedMin: z.number().int().positive().describe('建议游览时长（分钟）'),
  walkLevel: WalkLevelSchema.describe('步行强度：按推荐的适老路线、用上代步设施后估计'),
  walkMin: MinutesSchema.optional().describe('推荐路线的累计步行时间（分钟）'),
  stairs: nonEmpty('台阶情况'),
  mobilityAids: z.array(MobilityAidSchema).default([]).describe('代步设施：缆车、观光车、电瓶车、轮椅租借等'),
  accessibleRoute: nonEmpty('无障碍或少台阶路线说明'),
  toilets: nonEmpty('卫生间分布'),
  restPoints: nonEmpty('休息点（座椅、茶室等）'),
  specialEvents: z.array(SpecialEventSchema).default([]).describe('特殊活动，如 天安门广场升旗、降旗'),
  transport: z.array(LocalTransportSchema).default([]).describe('从各酒店片区过去的交通建议'),
  tags: textList('标签，如 世界文化遗产'),
  ...elderScoreFields,
  notes: textList('其他说明'),
});
export type Attraction = z.infer<typeof AttractionSchema>;

// ---------------------------------------------------------------------------
// 天气 weather.json
// ---------------------------------------------------------------------------

export const WeatherSchema = z
  .strictObject({
    city: nonEmpty('城市，如 北京'),
    date: DateSchema,
    weather: nonEmpty('天气，如 晴、多云转阴'),
    tempHigh: z.number().describe('最高气温（℃）'),
    tempLow: z.number().describe('最低气温（℃）'),
    wind: nonEmpty('风力，如 北风 3～4 级'),
    aqi: z.number().int().nonnegative().optional().describe('空气质量指数'),
    clothing: nonEmpty('穿衣建议，如 穿毛衣加薄羽绒服'),
    tips: textList('提醒，如 早晚温差大、空气干燥多喝水'),
  })
  .superRefine((v, ctx) => {
    if (v.tempLow > v.tempHigh) ctx.addIssue({ code: 'custom', path: ['tempLow'], message: '最低气温不能高于最高气温' });
  });
export type Weather = z.infer<typeof WeatherSchema>;

// ---------------------------------------------------------------------------
// 求助模板 help-presets.json
// ---------------------------------------------------------------------------

export const HELP_SCENES = ['rail', 'airport', 'attraction', 'hotel', 'any'] as const;
export type HelpScene = (typeof HELP_SCENES)[number];

export const HelpPresetSchema = z.strictObject({
  id: IdSchema.describe('模板编号，如 rail-gate'),
  scene: z.enum(HELP_SCENES).describe('适用场景：rail 高铁站 | airport 机场 | attraction 景点 | hotel 酒店 | any 通用'),
  label: z.string().min(1).max(8).describe('按钮文字（短，不超过 8 个字），如 找检票口'),
  template: TemplateSchema('普通话求助内容模板，可带 {dialectName}、{pickupName} 等占位符'),
  order: z.number().int().default(0).describe('同一场景内的显示顺序，小的在前'),
});
export type HelpPreset = z.infer<typeof HelpPresetSchema>;

// ---------------------------------------------------------------------------
// 常见问题 faq.json
// ---------------------------------------------------------------------------

/** 答案来源：行程卡编译器（任务 5.3）按 key 从订单和数据中生成答案 */
export const FAQ_ANSWER_KEYS = [
  'leaveTime',
  'ticketGate',
  'seat',
  'weather',
  'packing',
  'today',
  'pickup',
  'hotel',
  'medicine',
  'returnTrip',
] as const;
export type FaqAnswerKey = (typeof FAQ_ANSWER_KEYS)[number];

export const FaqSchema = z.strictObject({
  id: IdSchema.describe('问题编号，如 faq-leave'),
  label: z.string().min(1).max(16).describe('长辈端按钮上的问题（短，可写粤语口语），如 我哋几点出门？'),
  question: nonEmpty('普通话问题，如 我们几点出门？'),
  answerKey: z
    .enum(FAQ_ANSWER_KEYS)
    .describe(
      '答案来源：leaveTime 出门时间 | ticketGate 检票口或登机口 | seat 车厢座位 | weather 天气和穿衣 | packing 要带什么 | ' +
        'today 今天的安排 | pickup 谁来接、在哪接 | hotel 住哪里 | medicine 吃药提醒 | returnTrip 哪天怎么回家',
    ),
  when: z.enum(['travelDay', 'tourDay', 'any']).default('any').describe('适合在哪天显示：travelDay 乘车当天 | tourDay 游玩日 | any 都可以'),
  order: z.number().int().default(0).describe('显示顺序，小的在前'),
});
export type Faq = z.infer<typeof FaqSchema>;

// ---------------------------------------------------------------------------
// 演示故事 demo-story.json（单个对象）
// ---------------------------------------------------------------------------

export const ElderShapeSchema = z.strictObject({
  id: IdSchema.describe('长辈编号，如 mom、dad'),
  title: nonEmpty('称呼，如 妈妈'),
  name: nonEmpty('姓名（虚构）'),
  age: z.number().int().positive().optional(),
  phone: PhoneSchema,
  idNo: z.string().min(1).optional().describe('证件号（虚构）'),
  dialect: nonEmpty('会讲的语言或方言代码，如 yue 粤语、cmn 普通话'),
  isPrimary: z.boolean().describe('是否主联系人（接收行程卡），只能有一位'),
});

/** 出行信息的结构（与 shared/types.ts 的 TripRequest 一致）。业务校验规则见任务 4.1。 */
export const TripRequestShapeSchema = z.strictObject({
  childTitle: nonEmpty('下单人在长辈那里的称呼，如 女儿'),
  packageType: z.enum(PACKAGE_IDS),
  elders: z.array(ElderShapeSchema).min(1).max(2),
  origin: nonEmpty('出发城市，如 广州'),
  destination: z.string().min(1).optional().describe('目的地城市，如 北京；让 AI 推荐时不填'),
  aiRecommend: z.boolean(),
  departDate: DateSchema,
  returnDate: DateSchema.optional(),
  days: z.number().int().positive().optional(),
  homeToStationMin: MinutesSchema.optional().describe('从家到出发站或机场的时间（分钟）'),
  budget: PriceSchema.optional().describe('预算（元）'),
  pickup: z.strictObject({
    type: z.enum(['family', 'car', 'none']),
    name: z.string().min(1).optional(),
    phone: PhoneSchema.optional(),
  }),
  emergencyContact: z.strictObject({ name: nonEmpty('紧急联系人'), phone: PhoneSchema }),
  note: z.string().min(1).optional().describe('补充说明，如 结婚 40 周年'),
});

// 编译期检查：schema 解析结果与共用类型 TripRequest 一致
type Expect<T extends true> = T;
export type _TripRequestShapeMatches = Expect<z.infer<typeof TripRequestShapeSchema> extends TripRequest ? true : false>;
export type _TripRequestShapeCovers = Expect<TripRequest extends z.infer<typeof TripRequestShapeSchema> ? true : false>;

export const DemoStorySchema = z.strictObject({
  title: nonEmpty('故事标题，如 结婚 40 周年·爸妈的北京之旅'),
  request: TripRequestShapeSchema.describe('“填入示例信息”填入的出行信息'),
  demoStartAt: IsoSchema.optional().describe('演示时钟的起点（下单时），如 2026-10-26T20:00:00+08:00'),
  childLines: textList('演示中子女会说的话（按顺序），如 爸爸一直想看天安门升国旗'),
  careAnswers: z
    .array(
      z.strictObject({
        elderId: IdSchema.optional().describe('回答的是哪位长辈，引用 request.elders 的 id'),
        dimension: z.enum(CARE_DIMENSIONS).describe('关怀维度'),
        text: nonEmpty('回答内容，如 膝盖不好，爬不了台阶'),
      }),
    )
    .default([])
    .describe('回答关怀追问用的示例'),
  voiceMessageText: z.string().min(1).optional().describe('子女语音留言的文字内容'),
});
export type DemoStory = z.infer<typeof DemoStorySchema>;

// ---------------------------------------------------------------------------
// 数据集整体与交叉引用校验
// ---------------------------------------------------------------------------

/** DatasetSchema 的字段与 server/data 下文件的对应关系 */
export const DATASET_FILES = {
  packages: 'packages.json',
  destinations: 'destinations.json',
  trains: 'trains.json',
  flights: 'flights.json',
  stations: 'stations.json',
  services: 'services.json',
  hotels: 'hotels.json',
  attractions: 'attractions.json',
  weather: 'weather.json',
  helpPresets: 'help-presets.json',
  faq: 'faq.json',
  demoStory: 'demo-story.json',
} as const;
export type DatasetKey = keyof typeof DATASET_FILES;

const DatasetShapeSchema = z.strictObject({
  packages: z.array(PackageSchema).min(1),
  destinations: z.array(DestinationSchema).min(1),
  trains: z.array(TrainSchema),
  flights: z.array(FlightSchema),
  stations: z.array(StationSchema).min(1),
  services: z.array(ServiceSchema),
  hotels: z.array(HotelSchema),
  attractions: z.array(AttractionSchema),
  weather: z.array(WeatherSchema),
  helpPresets: z.array(HelpPresetSchema),
  faq: z.array(FaqSchema),
  demoStory: DemoStorySchema,
});
type DatasetShape = z.infer<typeof DatasetShapeSchema>;

type AddIssue = (path: (string | number)[], message: string) => void;

/** 检查同一集合内编号不重复，返回 id → 下标 */
function uniqueIndex<T>(key: string, items: T[], getId: (t: T) => string, add: AddIssue, field = 'id'): Map<string, number> {
  const seen = new Map<string, number>();
  items.forEach((item, i) => {
    const id = getId(item);
    const prev = seen.get(id);
    if (prev !== undefined) add([key, i, field], `编号 ${id} 与第 ${prev + 1} 条重复`);
    else seen.set(id, i);
  });
  return seen;
}

function checkReferences(d: DatasetShape, add: AddIssue): void {
  // 编号不重复
  const packageIdx = uniqueIndex('packages', d.packages, (p) => p.id, add);
  for (const id of PACKAGE_IDS) {
    if (!packageIdx.has(id)) add(['packages'], `缺少套餐 ${id}`);
  }
  uniqueIndex('destinations', d.destinations, (x) => x.id, add);
  uniqueIndex('destinations', d.destinations, (x) => x.city, add, 'city');
  uniqueIndex('trains', d.trains, (x) => x.id, add);
  uniqueIndex('flights', d.flights, (x) => x.id, add);
  uniqueIndex('services', d.services, (x) => x.id, add);
  uniqueIndex('hotels', d.hotels, (x) => x.id, add);
  uniqueIndex('attractions', d.attractions, (x) => x.id, add);
  uniqueIndex('helpPresets', d.helpPresets, (x) => x.id, add);
  uniqueIndex('faq', d.faq, (x) => x.id, add);
  uniqueIndex('weather', d.weather, (x) => `${x.city} ${x.date}`, add, 'date');

  const stationIdx = uniqueIndex('stations', d.stations, (x) => x.id, add);
  const stationOf = (id: string) => {
    const i = stationIdx.get(id);
    return i === undefined ? undefined : d.stations[i];
  };
  const checkStation = (path: (string | number)[], id: string, kind?: StationKind, city?: string) => {
    const s = stationOf(id);
    if (!s) return add(path, `站点 ${id} 不存在（stations.json 中没有这个编号）`);
    if (kind && s.kind !== kind) add(path, `站点 ${id} 是${s.kind === 'rail' ? '高铁站' : '机场'}，这里需要${kind === 'rail' ? '高铁站' : '机场'}`);
    if (city && s.city !== city) add(path, `站点 ${id} 在${s.city}，不在${city}`);
  };

  // 片区编号全数据集唯一，并记录所属城市
  const areaCity = new Map<string, string>();
  d.destinations.forEach((dest, i) =>
    dest.hotelAreas.forEach((a, j) => {
      if (areaCity.has(a.id)) add(['destinations', i, 'hotelAreas', j, 'id'], `片区编号 ${a.id} 重复`);
      else areaCity.set(a.id, dest.city);
    }),
  );
  const destinationCities = new Set(d.destinations.map((x) => x.city));
  const knownCities = new Set([...destinationCities, ...d.stations.map((s) => s.city)]);
  const attractionById = new Map(d.attractions.map((a) => [a.id, a]));

  const checkArea = (path: (string | number)[], areaId: string, city: string) => {
    const c = areaCity.get(areaId);
    if (c === undefined) add(path, `片区 ${areaId} 不存在（destinations.json 的 hotelAreas 中没有这个编号）`);
    else if (c !== city) add(path, `片区 ${areaId} 属于${c}，不属于${city}`);
  };
  const checkDestinationCity = (path: (string | number)[], city: string) => {
    if (!destinationCities.has(city)) add(path, `城市 ${city} 不是预置目的地（destinations.json 中没有）`);
  };

  d.destinations.forEach((dest, i) => {
    dest.railStationIds.forEach((id, j) => checkStation(['destinations', i, 'railStationIds', j], id, 'rail', dest.city));
    dest.airportIds.forEach((id, j) => checkStation(['destinations', i, 'airportIds', j], id, 'airport', dest.city));
    dest.featuredAttractionIds.forEach((id, j) => {
      const a = attractionById.get(id);
      if (!a) add(['destinations', i, 'featuredAttractionIds', j], `景点 ${id} 不存在`);
      else if (a.city !== dest.city) add(['destinations', i, 'featuredAttractionIds', j], `景点 ${id} 在${a.city}，不在${dest.city}`);
    });
  });

  d.trains.forEach((t, i) => {
    checkStation(['trains', i, 'fromStationId'], t.fromStationId, 'rail');
    checkStation(['trains', i, 'toStationId'], t.toStationId, 'rail');
  });
  d.flights.forEach((f, i) => {
    checkStation(['flights', i, 'fromAirportId'], f.fromAirportId, 'airport');
    checkStation(['flights', i, 'toAirportId'], f.toAirportId, 'airport');
  });
  d.services.forEach((s, i) => checkStation(['services', i, 'stationId'], s.stationId));

  d.hotels.forEach((h, i) => {
    checkDestinationCity(['hotels', i, 'city'], h.city);
    checkArea(['hotels', i, 'areaId'], h.areaId, h.city);
    h.transfers.forEach((tr, j) => checkStation(['hotels', i, 'transfers', j, 'toStationId'], tr.toStationId));
  });

  d.attractions.forEach((a, i) => {
    checkDestinationCity(['attractions', i, 'city'], a.city);
    a.transport.forEach((tr, j) => checkArea(['attractions', i, 'transport', j, 'fromAreaId'], tr.fromAreaId, a.city));
  });

  d.weather.forEach((w, i) => {
    if (!knownCities.has(w.city)) add(['weather', i, 'city'], `城市 ${w.city} 在数据集中没有车站或目的地`);
  });

  // 演示故事
  const req = d.demoStory.request;
  if (!d.stations.some((s) => s.city === req.origin)) {
    add(['demoStory', 'request', 'origin'], `出发城市 ${req.origin} 在数据集中没有车站或机场`);
  }
  if (req.destination !== undefined) checkDestinationCity(['demoStory', 'request', 'destination'], req.destination);
  const elderIds = uniqueIndex('demoStory', req.elders, (e) => e.id, (path, msg) => add(['demoStory', 'request', 'elders', ...path.slice(1)], msg));
  const primaryCount = req.elders.filter((e) => e.isPrimary).length;
  if (primaryCount !== 1) add(['demoStory', 'request', 'elders'], `主联系人应有且只有 1 位，当前为 ${primaryCount} 位`);
  d.demoStory.careAnswers.forEach((ans, i) => {
    if (ans.elderId !== undefined && !elderIds.has(ans.elderId)) {
      add(['demoStory', 'careAnswers', i, 'elderId'], `长辈 ${ans.elderId} 不在 request.elders 中`);
    }
  });
}

export const DatasetSchema = DatasetShapeSchema.superRefine((d, ctx) =>
  checkReferences(d, (path, message) => ctx.addIssue({ code: 'custom', path, message })),
);
export type DatasetData = z.infer<typeof DatasetSchema>;
/** 各 JSON 文件的原始内容（解析前，可以省略带默认值的字段） */
export type DatasetInput = z.input<typeof DatasetSchema>;

// ---------------------------------------------------------------------------
// 校验错误的格式化：指出是哪个文件、第几条（编号）、哪个字段
// ---------------------------------------------------------------------------

export interface DatasetIssue {
  /** 文件名，如 trains.json */
  file: string;
  /** 数组文件中的下标（从 0 开始） */
  index?: number;
  /** 这条数据的 id（有时） */
  id?: string;
  /** 字段路径，如 seatClasses[0].price；整条数据或整个文件的问题为空字符串 */
  field: string;
  message: string;
}

export function describeIssue(issue: DatasetIssue): string {
  const where = [
    issue.file,
    issue.index !== undefined ? ` 第 ${issue.index + 1} 条` : '',
    issue.id ? `（id=${issue.id}）` : '',
    issue.field ? ` 的 ${issue.field}` : '',
  ].join('');
  return `${where}：${issue.message}`;
}

function formatPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const seg of path) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else out += out === '' ? String(seg) : `.${String(seg)}`;
  }
  return out;
}

/** 把 zod 的校验问题换成“哪个文件、第几条、哪个字段” */
export function toDatasetIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[], raw: unknown): DatasetIssue[] {
  return issues.map((issue) => {
    const [key, ...rest] = issue.path;
    if (typeof key !== 'string' || !(key in DATASET_FILES)) {
      return { file: '数据集', field: formatPath(issue.path), message: issue.message };
    }
    const file = DATASET_FILES[key as DatasetKey];
    const [index, ...fieldPath] = rest;
    if (typeof index === 'number' && key !== 'demoStory') {
      const item = (raw as Record<string, unknown> | null)?.[key];
      const entity = Array.isArray(item) ? (item[index] as Record<string, unknown> | undefined) : undefined;
      const id = entity && typeof entity.id === 'string' ? entity.id : undefined;
      return { file, index, ...(id ? { id } : {}), field: formatPath(fieldPath), message: issue.message };
    }
    return { file, field: formatPath(rest), message: issue.message };
  });
}

export class DatasetValidationError extends Error {
  readonly issues: DatasetIssue[];
  constructor(issues: DatasetIssue[]) {
    const shown = issues.slice(0, 30).map((i) => `- ${describeIssue(i)}`);
    if (issues.length > 30) shown.push(`- ……另有 ${issues.length - 30} 处`);
    super(`演示数据校验失败（${issues.length} 处）：\n${shown.join('\n')}`);
    this.name = 'DatasetValidationError';
    this.issues = issues;
  }
}
