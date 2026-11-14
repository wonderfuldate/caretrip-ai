// 前后端共用的核心类型（见 design.md 的 Data Models）。时间统一使用演示时钟下的 ISO 字符串。

export type Mode = 'train' | 'flight';

export const CARE_DIMENSIONS = [
  'mobility',
  'health',
  'routine',
  'language',
  'hearingVision',
  'phone',
  'diet',
  'transportMode',
  'companion',
  'luggage',
  'lodging',
  'intensity',
  'weatherDocs',
] as const;

export type CareDimension = (typeof CARE_DIMENSIONS)[number];

export interface Elder {
  id: string;
  /** 称呼，如 妈妈 */
  title: string;
  name: string;
  age?: number;
  /** 11 位数字 */
  phone: string;
  idNo?: string;
  /** 如 yue 表示粤语 */
  dialect: string;
  /** 主联系人，接收行程卡 */
  isPrimary: boolean;
}

export interface TripRequest {
  /** 下单人在长辈那里的称呼，如 女儿 */
  childTitle: string;
  /** 孝心旅行 或 探亲出行 */
  packageType: 'gift' | 'visit';
  /** 1～2 位 */
  elders: Elder[];
  origin: string;
  /** 选择让 AI 推荐时为空 */
  destination?: string;
  aiRecommend: boolean;
  /** YYYY-MM-DD */
  departDate: string;
  returnDate?: string;
  days?: number;
  homeToStationMin?: number;
  budget?: number;
  pickup: { type: 'family' | 'car' | 'none'; name?: string; phone?: string };
  emergencyContact: { name: string; phone: string };
  note?: string;
}

export interface ProfileItem {
  id: string;
  elderId: string;
  dimension: CareDimension;
  /** 如 膝盖不好，爬不了台阶 */
  text: string;
  source: 'form' | 'answer' | 'inferred';
  /** 来自上次保存的长辈画像（需求 24.2，提交出行信息时带出；子女或 AI 修改后去掉） */
  saved?: boolean;
}

export interface CareQuestion {
  id: string;
  elderId?: string;
  dimension: CareDimension;
  text: string;
  /** 快捷选项；另有自由回答和跳过 */
  options: string[];
}

export interface Leg {
  id: string;
  direction: 'outbound' | 'return';
  mode: Mode;
  /** 车次或航班编号 */
  productId: string;
  /** 车站或机场编号 */
  fromId: string;
  toId: string;
  departAt: string;
  arriveAt: string;
  seatClass: string;
  /** 如 靠过道、近卫生间 */
  seatPref?: string;
  // 以下为展示用的冗余信息（方案组装时从数据集填入，前端不用再查数据集）
  /** 出发站或机场名称，如 广州南站 */
  fromName: string;
  /** 到达站或机场名称，如 北京西站 */
  toName: string;
  /** 出发航站楼（飞机），如 主航站楼 */
  fromTerminal?: string;
  /** 到达航站楼（飞机），如 T2 */
  toTerminal?: string;
  /** 车型（高铁，如 复兴号 CR400AF-A）或航司（飞机，如 中国南方航空） */
  carrier: string;
  /** 历时（分钟） */
  durationMin: number;
  /** 席别或舱位名称，如 一等座、经济舱 */
  seatClassName: string;
  /** 所选席别或舱位的单价（元/人） */
  price: number;
}

export interface Slot {
  /** HH:mm */
  start: string;
  end?: string;
  kind: 'attraction' | 'meal' | 'rest' | 'medicine' | 'transit' | 'hotel' | 'free';
  attractionId?: string;
  text: string;
  walkLevel?: 'low' | 'mid' | 'high';
  localTransport?: { mode: string; minutes: number; cost: number };
  /** 景点名称（有 attractionId 时） */
  attractionName?: string;
  /** 要预订的代步设施名称，如 八达岭北索道 */
  aids?: string[];
  /** 门票优惠说明，如 60 周岁以上半价；两位长辈不同时分别写明 */
  ticketNote?: string;
  /** 入园方式，如 刷身份证入园（行程卡编译时从景点数据补充，方案中没有） */
  entryMethod?: string;
  /** 推荐的入口和出口，如 午门（南门）进，神武门（北门）出（行程卡编译时从景点数据补充） */
  entrance?: string;
}

export interface DayPlan {
  date: string;
  title: string;
  slots: Slot[];
}

export interface LineItem {
  /** aid 为景点的代步设施（缆车、观光车等） */
  category: 'train' | 'flight' | 'hotel' | 'ticket' | 'aid' | 'service' | 'car' | 'aiService';
  /** 对应实体的编号：车次或航班号、酒店、景点（门票和代步设施）、服务、套餐 */
  refId: string;
  name: string;
  unitPrice: number;
  qty: number;
  /** unitPrice × qty */
  amount: number;
  /** 游玩日期（门票和代步设施） */
  date?: string;
}

/** 方案中的车站和机场服务（不含接站专车，接站专车见 Plan.pickup） */
export interface PlanService {
  id: string;
  type: 'guide' | 'wheelchair' | 'luggage' | 'priority' | 'car';
  name: string;
  /** 所属车站或机场编号 */
  stationId: string;
  meetPoint: string;
  /** 元/次 */
  price: number;
}

export interface Plan {
  /** 目的地城市，如 北京 */
  destination: string;
  /** 出行人数（长辈人数） */
  travelers: number;
  legs: Leg[];
  serviceIds: string[];
  /** 与 serviceIds 一一对应的服务详情 */
  services: PlanService[];
  pickup?: {
    type: 'family' | 'car';
    serviceId?: string;
    name: string;
    phone?: string;
    meetPoint: string;
    meetAt: string;
    /** 接站专车的车辆和司机（type 为 car 时） */
    car?: { vehicle: string; driverTitle: string; driverPhone: string; plate: string; pickupPoint: string };
  };
  hotel?: {
    hotelId: string;
    roomTypeId: string;
    nights: number;
    /** 间数 */
    rooms: number;
    name: string;
    roomName: string;
    address: string;
    /** 片区名称，如 前门·天安门 */
    areaName: string;
    /** 最近的地铁站，如 地铁 2 号线、5 号线崇文门站 A 口，步行 5 分钟 */
    metro: string;
    elderTagNames: string[];
    /** 每晚房价（元/间） */
    pricePerNight: number;
    /** 入住日期 YYYY-MM-DD */
    checkIn: string;
    /** 退房日期 YYYY-MM-DD */
    checkOut: string;
  };
  days: DayPlan[];
  leaveAt: string;
  leaveAtDefaulted: boolean;
  lineItems: LineItem[];
  total: number;
  overBudget?: number;
}

export interface StepGuide {
  key: string;
  title: string;
  mandarin: string;
  dialect: string;
  audioUrl?: string;
}

export interface LegGuide {
  legId: string;
  mode: Mode;
  direction: Leg['direction'];
  /** 车次或航班号 */
  productId: string;
  fromName: string;
  toName: string;
  departAt: string;
  arriveAt: string;
  /** 建议出门时间：去程为方案的 leaveAt；返程 = 出发时间 − 酒店到站车程 − 预留时间（高铁 60、飞机 120 分钟） */
  leaveAt: string;
  /** 座位，如 2 车 6C、6D（高铁）或 32C、32D（飞机），两位长辈相邻 */
  seatText: string;
  /** 固定 6 步 */
  steps: StepGuide[];
  /** 0～6，6 表示本段已完成 */
  current: number;
  delayMin: number;
  /** 与接站人会合的时间（长辈点“我见到{接站人}了”或演示控制的会合事件，见 server/elder/progress.ts） */
  metAt?: string;
  /** 入住酒店的时间（长辈点“到酒店了”或演示控制的入住事件） */
  checkinAt?: string;
  /** 本程结束的时间：方案有酒店时为入住，没有酒店时为与接站人会合（需求 18.6） */
  endedAt?: string;
  /** 这段的晚点处理记录（第一次晚点事件时写入，见 DelayHandling 和 server/elder/delay.ts） */
  delayHandling?: DelayHandling;
}

export type ReminderKind =
  | 'eve'
  | 'leave'
  | 'medicine'
  | 'stretch'
  | 'arriving'
  | 'dayLeave'
  | 'meal'
  | 'nap'
  | 'backHotel';

export interface Reminder {
  id: string;
  kind: ReminderKind | (string & {});
  triggerAt: string;
  mandarin: string;
  dialect: string;
  audioUrl?: string;
  status: 'scheduled' | 'shown' | 'acked' | 'skipped';
}

/** 一段播报内容：普通话原文、方言改写（编译时先填普通话原文，方言改写后替换）和预合成的语音 */
export interface SpokenText {
  mandarin: string;
  dialect: string;
  audioUrl?: string;
}

/** 每日卡片（“全部行程”中每天一张） */
export interface DayCard extends SpokenText {
  date: string;
  /** 如 10月29日 周四 故宫 */
  title: string;
}

/** 行程卡中的常见问题和预先生成的答案 */
export interface TripCardFaq {
  /** faq.json 的问题编号；与日期有关的问题每个日期一条，编号相同、date 不同 */
  id: string;
  /** 长辈端按钮上的问题，如 我哋几点出门？ */
  label: string;
  /** 普通话问题 */
  question: string;
  /** 答案来源，见 faq.json 的 answerKey */
  answerKey: string;
  /** 只适用于这一天的答案（YYYY-MM-DD）；没有时适用于任何一天 */
  date?: string;
  answerMandarin: string;
  answerDialect: string;
  audioUrl?: string;
}

/**
 * 行程卡的后台处理进度（server/tripcard/pipeline.ts），供演示控制条显示。
 * 计数都按去重后的文字条数；编译时只有两个完成标记，计数在对应步骤完成或进行中写入。
 */
export interface TripCardCompiled {
  /** 方言改写已完成（改写失败的批次保留普通话原文，也算完成） */
  dialectDone: boolean;
  /** 语音预合成已完成（单条失败只计入 audioFailed） */
  audioDone: boolean;
  /** 需要方言改写的文字条数（改写完成时写入） */
  dialectTotal?: number;
  /** 改写成功的条数（其余保留普通话原文） */
  dialectReady?: number;
  /** 需要语音的文字条数（开始预合成时写入） */
  audioTotal?: number;
  /** 已有语音的条数（预合成过程中每约 10 条或每 3 秒更新） */
  audioReady?: number;
  /** 合成失败的条数 */
  audioFailed?: number;
}

export interface TripCard {
  orderId: string;
  primaryElderId: string;
  /**
   * 子女的留言（送出时写入，见 server/tripcard/send.ts）：text 为文字留言原文；voice 的 audioUrl 为上传的录音。
   * 文字留言的 dialectText、audioUrl 是长辈方言的文字和朗读语音，可能在送出后稍晚补上（没有时前端用原文）。
   */
  message?: { kind: 'text' | 'voice'; text?: string; audioUrl?: string; dialectText?: string };
  legs: LegGuide[];
  /** 方案的每日行程，景点时间段补充了入园方式和入口 */
  days: DayPlan[];
  reminders: Reminder[];
  faq: TripCardFaq[];
  /** 行程概要：去哪里、哪天出发和回来、每天大概去哪（首次打开时播报） */
  overview: SpokenText;
  /** 从去程出发到返程到达，每天一张 */
  dayCards: DayCard[];
  /** 发给接站人（司机或家人）的消息；方案没有接站安排时没有 */
  pickupMessage?: { to: string; text: string };
  /** 方言改写和语音预合成的进度（编译后两项都为 false，后台完成后改为 true），见 TripCardCompiled */
  compiled: TripCardCompiled;
  delivered: boolean;
  /** 送出时间（演示时钟）；送出前没有 */
  deliveredAt?: string;
  opened: boolean;
  locationConsent?: boolean;
  /** 整趟行程结束：最后一段大交通的本程结束时为 true（去程入住酒店只结束去程，见 LegGuide.endedAt） */
  tripEnded: boolean;
  /** 游玩日进度（需求 17.5、17.6），按日期先后 */
  dayProgress?: DayProgress[];
  /** 本程结束时告诉长辈的方言话（需求 18.7），见 EndNotice */
  endNotice?: EndNotice;
  /** 晚点或延误时告诉长辈的话（需求 15.1、15.5），见 DelayNotice；只保留最新的一条 */
  delayNotice?: DelayNotice;
}

/** 某一天的进度（看护面板）：已出门、已到达的景点、已返回酒店 */
export interface DayProgress {
  /** YYYY-MM-DD */
  date: string;
  /** 已出门：当天第一条进度（到达景点或返回酒店）的时间 */
  leftAt?: string;
  /** 已到达的景点，按到达先后 */
  attractions: { attractionId?: string; name: string; at: string }[];
  /** 已返回酒店（最近一次） */
  backHotelAt?: string;
}

/** 本程结束时告诉长辈的话，如“已经通知了女儿，你们到酒店了，好好休息。” */
export interface EndNotice extends SpokenText {
  id: string;
  /** 结束的是哪一段大交通 */
  legId: string;
  at: string;
  /** 方言改写和语音合成已完成（合成失败时也为 true，此时没有 audioUrl，前端用文字或浏览器朗读） */
  ready: boolean;
}

/**
 * 晚点或延误时告诉长辈的话（server/elder/delay.ts）：先填普通话原文（ready 为 false），后台改写成方言并合成语音后 ready 为 true。
 * comfort：晚点安抚，如“列车晚点约 20 分钟，预计 18:20 到北京西站。坐着休息，不用着急，张师傅会等你们。”；
 * pickup：子女推后接站后，告诉长辈接站人会在新的时间等候。
 */
export interface DelayNotice extends SpokenText {
  id: string;
  kind: 'comfort' | 'pickup';
  /** 晚点的是哪一段大交通 */
  legId: string;
  at: string;
  delayMin: number;
  /** 新的预计到达时间 = 原到达时间 + 晚点分钟数 */
  arriveAt: string;
  /** pickup：新的接站时间 */
  meetAt?: string;
  ready: boolean;
}

/** 某段大交通的晚点处理（看护面板的晚点通知和子女已确认的处理，见 server/elder/delay.ts） */
export interface DelayHandling {
  /** 这次晚点在看护面板上的通知编号（还没处理的通知随晚点分钟数原地更新） */
  notificationId: string;
  /** 接站已推后的分钟数：接站时间 = 原接站时间 + 这个值；还没推后时为 0 */
  pickupShiftMin: number;
  /** 晚点不少于 60 分钟时提供的改签方案和调整当天安排的方案（模拟，写在通知里，子女确认后执行） */
  rebookPlan?: string;
  adjustDayPlan?: string;
  /** 子女确认改签方案、调整当天安排的时间 */
  rebookedAt?: string;
  dayAdjustedAt?: string;
}

export interface ChatMessage {
  role: 'child' | 'assistant' | 'progress';
  text: string;
  at: string;
  /** 出错提示（如“AI 暂时没有响应，请点重试”），子女端在旁边显示重试按钮；不作为对话历史交给模型 */
  error?: boolean;
}

/** 关怀维度的中文名（画像分组和追问展示用） */
export const CARE_DIMENSION_NAMES: Readonly<Record<CareDimension, string>> = {
  mobility: '行动能力',
  health: '健康与用药',
  routine: '作息',
  language: '语言与读写',
  hearingVision: '听力与视力',
  phone: '手机使用',
  diet: '饮食',
  transportMode: '交通方式',
  companion: '同行与接送',
  luggage: '行李',
  lodging: '住宿',
  intensity: '游玩强度',
  weatherDocs: '天气与证件',
};

/**
 * 一轮规划对话的类型：initial 提交出行信息后的初版方案；chat 子女发一句话；careAnswers 一批关怀追问回答完；
 * profile 子女修改或删除画像；destination 选定 AI 推荐的目的地；retry 重新执行上一次出错的那一轮。
 */
export type PlanningKind = 'initial' | 'chat' | 'careAnswers' | 'profile' | 'destination' | 'retry';

/** 规划助手的运行状态（DemoState.planning；成功结束后删除） */
export interface PlanningState {
  /** 正在规划；为 true 时新的对话请求返回 409 */
  busy: boolean;
  /** 本轮的类型（重试时为被重试那一轮的类型） */
  kind: PlanningKind;
  /** 本轮编号；一键重置或重新提交出行信息后编号变化，旧的一轮结果被丢弃 */
  turnId: string;
  /** 进度文字，按出现顺序去重，如 正在查高铁、正在挑选适老酒店 */
  progress: string[];
  /** 开始时间（演示时钟） */
  startedAt: string;
  /** 出错原因（busy 为 false 时）；子女端显示“AI 暂时没有响应”和重试按钮 */
  error?: string;
  /** 本轮的输入，供 /api/planner/retry 重新执行；careAnswers 是本轮附带的一批追问回答 */
  lastTurn?: { kind: Exclude<PlanningKind, 'retry'>; text: string; careAnswers?: string };
}

/** AI 推荐的目的地（子女选择“让 AI 推荐”时），子女选定后再规划 */
export interface DestinationChoice {
  city: string;
  reason: string;
}

/** 已回答或跳过、还没交给模型的关怀追问（一批追问全部处理完后一起交给模型） */
export interface CareAnswerRecord {
  questionId: string;
  elderId?: string;
  dimension: CareDimension;
  question: string;
  /** null 表示“不清楚，跳过” */
  answer: string | null;
}

/** 子订单品类，与方案分项的品类相同 */
export type SubOrderCategory = LineItem['category'];

/** 模拟支付后按品类生成的子订单（需求 8.3，由方案分项生成，见 shared/order.ts 的 buildSubOrders） */
export interface SubOrder {
  category: SubOrderCategory;
  /** 展示用的品类名称：高铁票、机票、酒店、景点门票、代步设施、车站和机场服务、接站专车、AI 陪行服务 */
  categoryName: string;
  /** 对应实体的编号（与方案分项的 refId 相同） */
  refId: string;
  /** 如 高铁票 G66 广州南站→北京西站 一等座 */
  name: string;
  unitPrice: number;
  /** 车票和机票为张数（= 出行长辈人数）；酒店为 晚数 × 间数；门票每张一个子订单（1）；其余为次数 */
  qty: number;
  /** unitPrice × qty（两位小数） */
  amount: number;
  /** 游玩日期（门票和代步设施） */
  date?: string;
  /** 酒店订单的晚数和间数（qty = nights × rooms） */
  nights?: number;
  rooms?: number;
}

/** 已支付的订单（模拟支付，不发生真实扣款） */
export interface Order {
  /** 如 TC202610262345：固定前缀 + 演示日期 + 4 位序号 */
  id: string;
  status: 'paid';
  /** 支付时的演示时间 ISO */
  paidAt: string;
  /** 合计 = 方案合计 = 子订单金额之和 */
  total: number;
  packageType: TripRequest['packageType'];
  /** 如 孝心旅行 */
  packageName: string;
  subOrders: SubOrder[];
}

export interface TimelineEntry {
  id: string;
  at: string;
  text: string;
  source: 'location' | 'elder' | 'demo';
}

export interface Notification {
  id: string;
  kind: string;
  text: string;
  at: string;
  handled: boolean;
  actions?: string[];
}

export interface PickupMessage {
  at: string;
  to: string;
  text: string;
}

export interface DemoState {
  version: number;
  clock: { baseDemo: string; baseReal: number; speed: number };
  request?: TripRequest;
  chat: ChatMessage[];
  profile: ProfileItem[];
  /** 键为 elderId:dimension */
  careAsked: { answered: string[]; skipped: string[] };
  pendingQuestions: CareQuestion[];
  /** 已回答或跳过、还没交给模型的追问（规划助手用） */
  careBatch?: CareAnswerRecord[];
  /** 规划助手的运行状态：进行中、出错（可重试）；没有进行中的一轮时不存在 */
  planning?: PlanningState;
  /** AI 推荐的目的地，子女选定后清空 */
  destinationOptions?: DestinationChoice[];
  plan?: Plan;
  order?: Order;
  tripCard?: TripCard;
  timeline: TimelineEntry[];
  notifications: Notification[];
  pickupMessages: PickupMessage[];
  modelOverrides: Record<string, string>;
  /** 当前的求助卡和工作人员的回答（任务 6.4，见 HelpSession）；还没用过求助卡时没有 */
  help?: HelpSession;
  /** 本次订单是否已询问保存长辈画像（需求 24.1，见 server/routes/profiles.ts）；重新提交出行信息或一键重置后没有 */
  profileSave?: { asked: boolean; saved: boolean; at?: string };
  /** 拍照问路用过的照片（任务 13.1，见 PhotoRecord；13.2 回忆短片会用到）；还没拍过时没有 */
  photos?: PhotoRecord[];
  /** 最近一次拍照问路的回答（任务 13.1）：演示控制条用预置照片触发时，长辈端据此整屏显示 */
  lastPhotoAnswer?: PhotoAnswer;
  /** 最近一次生成的回忆短片（任务 13.2，见 MemoryReel 和 server/memory/）；还没生成过或一键重置后没有 */
  memory?: MemoryReel;
}

/** WebSocket /ws 只发送这一种消息 */
export interface SnapshotMessage {
  type: 'snapshot';
  version: number;
  /** 发送时服务端的真实时间（毫秒），前端据此校正本机与服务端的时钟差（GET /api/state 同样返回） */
  serverNow: number;
  state: DemoState;
}

// ---- 长辈问答 POST /api/elder/ask（需求 12；design.md 组件 9；任务 6.3）----

/** 常见问题按钮：编号（再发给 /api/elder/ask 的 faqId）和按钮上的文字 */
export interface ElderFaqButton {
  id: string;
  label: string;
}

/** 听懂了：给出回答（需求 12.2～12.4） */
export interface ElderAskAnswer {
  ok: true;
  recognized: true;
  /** faq：常见问题按钮，用预生成的答案；model：自由提问，elderQa 模型回答 */
  source: 'faq' | 'model';
  /** 常见问题编号（source 为 faq 时） */
  faqId?: string;
  /** 长辈的问题：识别出的文字，或常见问题按钮上的文字 */
  question: string;
  /** 方言回答，用于播报和大字显示 */
  answerDialect: string;
  /** 普通话对照（同时写入看护面板时间线） */
  answerMandarin: string;
  /** 出行资料中没有答案：回答里已讲明不确定，并引导用求助卡或联系子女 */
  unsure: boolean;
  /** 方言语音；合成失败或由浏览器朗读时没有 */
  audioUrl?: string;
  /** 服务端处理耗时（毫秒） */
  ms: number;
}

/** 没听清楚：用方言请长辈再说一遍，并给 3～4 个常见问题按钮（需求 12.5） */
export interface ElderAskRetry {
  ok: true;
  recognized: false;
  /** empty：识别结果为空或太短；asrError：识别出错；modelError：模型出错或超时 */
  reason: 'empty' | 'asrError' | 'modelError';
  /** 识别出的文字（太短或模型出错时） */
  question?: string;
  /** 方言的“请再说一次” */
  retryDialect: string;
  retryMandarin: string;
  retryAudioUrl?: string;
  faqs: ElderFaqButton[];
  ms: number;
}

export type ElderAskResponse = ElderAskAnswer | ElderAskRetry;

// ---- 求助卡 /api/help/presets、/api/help/card、/api/help/reply（需求 16；design.md 组件 10；任务 6.4）----

/** 求助场景（与 help-presets.json 的 scene 相同）：高铁站、机场、景点、酒店、通用 */
export type HelpSceneName = 'rail' | 'airport' | 'attraction' | 'hotel' | 'any';

/** 常用求助大按钮：编号（再发给 /api/help/card 的 presetId）、长辈方言的按钮文字和普通话原文 */
export interface HelpPresetButton {
  id: string;
  /** 长辈方言的按钮文字（粤语如 揾检票口） */
  label: string;
  /** 普通话按钮文字（help-presets.json 的 label，如 找检票口） */
  labelMandarin: string;
}

/** 求助卡（长辈端用大字给工作人员看） */
export interface HelpCard {
  id: string;
  at: string;
  /** preset：常用求助按钮，套用模板，不调用模型；model：长辈说出需求，helpCard 模型生成；fallback：模型没有结果，用通用模板 */
  source: 'preset' | 'model' | 'fallback';
  presetId?: string;
  /** 按钮上的普通话文字（常用求助时），如 找接站的人 */
  label?: string;
  /** 求助卡全文（普通话大字）：礼貌开场、只会讲哪种方言、需求、谢谢 */
  text: string;
  /** 需求部分（不含开场、方言说明和谢谢），写入看护面板 */
  need: string;
  /** 长辈会讲的方言，如 粤语 */
  dialectName: string;
  /** 给工作人员的提示：按住按钮说普通话，手机会翻译给老人听 */
  dialectNote: string;
  /** 长辈说的话（语音识别结果；说出需求时才有） */
  heard?: string;
  /** 给长辈听的方言话：复述需求，请长辈把手机给工作人员看 */
  elderDialect: string;
  /** elderDialect 的语音；合成失败或由浏览器朗读时没有 */
  elderAudioUrl?: string;
}

/** 工作人员的一次回答 */
export interface HelpReply {
  id: string;
  at: string;
  /** 识别出的文字或工作人员输入的文字 */
  heard: string;
  /** 普通话原文（补上标点、改正明显的同音错字），大字显示 */
  mandarin: string;
  /** 翻译成长辈方言的文字，大字显示并播放 */
  dialect: string;
  audioUrl?: string;
  /** 工作人员在文字框里输入的（识别不了时） */
  typed: boolean;
  /** 经过模型翻译；长辈讲普通话或模型没有结果时为 false，dialect 与普通话相同 */
  translated: boolean;
}

/** 当前求助：一张求助卡和工作人员的回答。新生成的求助卡替换旧的；orderId 为生成时的行程卡订单号 */
export interface HelpSession {
  orderId: string;
  card: HelpCard;
  replies: HelpReply[];
}

/** GET /api/help/presets：当前场景的 4 个常用求助按钮（需求 16.3） */
export interface HelpPresetsResponse {
  ok: true;
  scene: HelpSceneName;
  /** 乘车日的阶段：depart 出发（出门到上车），arrive 到达（快到站和出站之后） */
  phase?: 'depart' | 'arrive';
  presets: HelpPresetButton[];
}

/** POST /api/help/card 生成了求助卡 */
export interface HelpCardResult {
  ok: true;
  recognized: true;
  card: HelpCard;
  /** 给长辈听的方言话（同 card.elderDialect） */
  elderDialect: string;
  elderAudioUrl?: string;
  ms: number;
}

/** POST /api/help/card 没听清长辈说的话：方言请再讲一次，并给 4 个常用求助按钮 */
export interface HelpCardRetry {
  ok: true;
  recognized: false;
  /** empty：识别结果为空或太短；asrError：识别出错 */
  reason: 'empty' | 'asrError';
  heard?: string;
  retryDialect: string;
  retryMandarin: string;
  retryAudioUrl?: string;
  presets: HelpPresetButton[];
  ms: number;
}

export type HelpCardResponse = HelpCardResult | HelpCardRetry;

/** POST /api/help/reply 工作人员的回答已翻译（需求 16.5） */
export interface HelpReplyAnswer {
  ok: true;
  recognized: true;
  cardId: string;
  reply: HelpReply;
  /** 以下同 reply 中的字段，方便前端直接使用 */
  mandarin: string;
  dialect: string;
  audioUrl?: string;
  ms: number;
}

/** POST /api/help/reply 识别不了工作人员的回答：请工作人员再说一遍，并提供文字输入框（需求 16.6） */
export interface HelpReplyRetry {
  ok: true;
  recognized: false;
  reason: 'empty' | 'asrError';
  heard?: string;
  retryMandarin: string;
  allowText: true;
  ms: number;
}

export type HelpReplyResponse = HelpReplyAnswer | HelpReplyRetry;

// ---- 拍照问路 POST /api/elder/photo（需求 22；design.md 组件 13；任务 13.1）----

/** 拍照问路用过的一张照片：长辈拍的存在 data/media，预置照片指向 /photos/{文件名} */
export interface PhotoRecord {
  id: string;
  url: string;
  /** 演示时间 */
  at: string;
  /** 演示日期 YYYY-MM-DD（回忆短片按天取照片） */
  date: string;
  /** 演示控制条的预置照片编号 */
  presetId?: string;
  /** 预置照片的标题，如 北京西站·北2出站口 */
  title?: string;
}

/** 拍照问路的回答：matched 为 false 时是“看不清楚”，引导长辈用求助卡 */
export interface PhotoAnswer {
  id: string;
  /** 演示时间 */
  at: string;
  /** 回答时的行程卡订单号；长辈端只显示当前订单的回答 */
  orderId: string;
  /** 真实时间（毫秒），长辈端只弹出刚刚产生的回答 */
  realAt: number;
  photoUrl: string;
  matched: boolean;
  /** 方言大字，用于播报 */
  dialect: string;
  /** 普通话对照 */
  mandarin: string;
  audioUrl?: string;
  /** 识别出的牌子文字（给子女看，长辈端不显示） */
  signText?: string;
  presetId?: string;
  /** 预置照片的标题 */
  title?: string;
}

export interface PhotoAskResponse extends PhotoAnswer {
  ok: true;
  /** 服务端处理耗时（毫秒） */
  ms: number;
}

/** 演示控制条的一张预置指示牌照片 */
export interface PhotoPreset {
  id: string;
  title: string;
  url: string;
  /** 拍摄场景：高铁站、机场或景点 */
  scene: 'rail' | 'airport' | 'attraction';
}

/** GET /api/elder/photo/presets */
export interface PhotoPresetsResponse {
  ok: true;
  presets: PhotoPreset[];
}

// ---- 回忆短片 POST /api/memory/generate、GET /api/memory（需求 23；design.md 组件 13；任务 13.2）----

/** 回忆短片的一个场景：一张照片，配日期地点小标签、一句旁白（方言语音）和字幕 */
export interface MemoryScene {
  /** YYYY-MM-DD */
  date: string;
  /** 如 10月29日 */
  dateLabel: string;
  /** 如 故宫博物院 */
  place: string;
  /** /media/photo-….jpg（长辈拍的）、/photos/…（拍照问路的预置照片）或 /memory-photos/…（回忆短片的预置照片） */
  photoUrl: string;
  /** 模板句，如 10月29日，故宫博物院（模型没有写出旁白时也用它） */
  caption: string;
  /** 方言旁白（长辈端字幕、语音） */
  dialect: string;
  /** 普通话字幕（子女端） */
  mandarin: string;
  /** 方言语音；合成失败时没有，前端用浏览器朗读 */
  audioUrl?: string;
  /** 这一张停留的时长：max(4 秒, 语音时长 + 0.8 秒)，总长不足 30 秒时按比例拉长 */
  durationMs: number;
}

/** 回忆短片：generating 生成中（progress 为进度），ready 可以播放，failed 失败（error 为原因，可以重试） */
export interface MemoryReel {
  id: string;
  status: 'generating' | 'ready' | 'failed';
  error?: string;
  /** 开始生成时的演示时间 */
  createdAt: string;
  /** 生成时的行程卡订单号 */
  orderId: string;
  /** 如 爸妈北京之旅 */
  title: string;
  scenes: MemoryScene[];
  /** 各场景时长之和 */
  totalMs: number;
  /** 生成用时（真实时间，毫秒，目标 60 秒以内） */
  genMs?: number;
  /** 生成中的进度：script 写旁白，voice 配音（done/total 为已配好的场景数） */
  progress?: { stage: 'script' | 'voice'; done: number; total: number };
}

/** POST /api/memory/generate 和 GET /api/memory 的响应 */
export interface MemoryResponse {
  ok: true;
  memory: MemoryReel | null;
}
