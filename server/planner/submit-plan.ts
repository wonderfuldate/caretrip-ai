// submit_plan 工具的参数：严格 JSON Schema（交给模型）、对应的 zod 校验和 TypeScript 类型（设计文档组件 7）。
// 规划助手每轮最后调用 submit_plan 交回：给子女的回复、方案草稿（只含编号和每日安排）、关怀追问、画像更新和推荐目的地。
// 方案草稿由 assemble.ts 换成数据集实体并计价。
import { z } from 'zod';
import { CARE_DIMENSIONS, type Slot } from '../../shared/types';
import { nullable, parseToolArgs, type ParsedArgs } from './args';

export const SLOT_KINDS = ['attraction', 'meal', 'rest', 'medicine', 'transit', 'hotel', 'free'] as const satisfies readonly Slot['kind'][];
export const SLOT_WALK_LEVELS = ['low', 'mid', 'high'] as const;
export const PROFILE_OPS = ['add', 'update', 'remove'] as const;

// ---------------------------------------------------------------------------
// zod 校验（模型偶尔漏掉可空字段时按 null 处理，漏掉数组时按空数组处理）
// ---------------------------------------------------------------------------

const list = <T extends z.ZodType>(item: T) => z.array(item).default([]);

export const LegDraftSchema = z.object({
  direction: z.enum(['outbound', 'return']),
  mode: z.enum(['train', 'flight']),
  productId: z.string().trim().min(1),
  seatClass: z.string().trim().min(1),
  seatPref: nullable(z.string()),
});

export const SlotDraftSchema = z.object({
  start: z.string(),
  end: nullable(z.string()),
  kind: z.enum(SLOT_KINDS),
  attractionId: nullable(z.string()),
  text: z.string(),
  walkLevel: nullable(z.enum(SLOT_WALK_LEVELS)),
  aids: list(z.string()),
});

export const DayDraftSchema = z.object({
  date: z.string(),
  title: z.string(),
  slots: list(SlotDraftSchema),
});

export const PlanDraftSchema = z.object({
  legs: list(LegDraftSchema),
  serviceIds: list(z.string()),
  pickup: z.object({ type: z.enum(['family', 'car', 'none']), serviceId: nullable(z.string()) }),
  hotel: nullable(z.object({ hotelId: z.string(), roomTypeId: z.string() })),
  days: list(DayDraftSchema),
});

export const CareQuestionDraftSchema = z.object({
  elderId: nullable(z.string()),
  dimension: z.enum(CARE_DIMENSIONS),
  text: z.string(),
  options: list(z.string()),
});

export const ProfileUpdateDraftSchema = z.object({
  op: z.enum(PROFILE_OPS),
  id: nullable(z.string()),
  elderId: nullable(z.string()),
  dimension: z.enum(CARE_DIMENSIONS),
  text: z.string(),
});

export const DestinationOptionDraftSchema = z.object({ city: z.string(), reason: z.string() });

export const SubmitPlanArgsSchema = z.object({
  reply: z.string(),
  plan: nullable(PlanDraftSchema),
  careQuestions: list(CareQuestionDraftSchema),
  profileUpdates: list(ProfileUpdateDraftSchema),
  destinationOptions: list(DestinationOptionDraftSchema),
});

export type LegDraft = z.output<typeof LegDraftSchema>;
export type SlotDraft = z.output<typeof SlotDraftSchema>;
export type DayDraft = z.output<typeof DayDraftSchema>;
export type PlanDraft = z.output<typeof PlanDraftSchema>;
export type CareQuestionDraft = z.output<typeof CareQuestionDraftSchema>;
export type ProfileUpdateDraft = z.output<typeof ProfileUpdateDraftSchema>;
export type DestinationOptionDraft = z.output<typeof DestinationOptionDraftSchema>;
/** submit_plan 的参数 */
export type SubmitPlanArgs = z.output<typeof SubmitPlanArgsSchema>;

/** 解析 submit_plan 的参数（JSON 字符串或对象） */
export function parseSubmitPlanArgs(raw: unknown): ParsedArgs<SubmitPlanArgs> {
  return parseToolArgs(SubmitPlanArgsSchema, raw);
}

// ---------------------------------------------------------------------------
// 严格 JSON Schema（所有属性都在 required 中，additionalProperties 为 false，可选项用可空类型）
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

const str = (description: string): Json => ({ type: 'string', description });
const nullableStr = (description: string): Json => ({ type: ['string', 'null'], description });
const enumOf = (values: readonly string[], description: string): Json => ({ type: 'string', enum: [...values], description });
const nullableEnum = (values: readonly string[], description: string): Json => ({
  type: ['string', 'null'],
  enum: [...values, null],
  description,
});
const arr = (items: Json, description: string): Json => ({ type: 'array', items, description });
const obj = (properties: Record<string, Json>, description?: string): Json => ({
  type: 'object',
  ...(description ? { description } : {}),
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

const DIMENSION_DESC =
  '关怀维度：mobility 行动能力 | health 健康与用药 | routine 作息 | language 语言与读写 | hearingVision 听力与视力 | ' +
  'phone 手机使用 | diet 饮食 | transportMode 交通方式 | companion 同行与接送 | luggage 行李 | lodging 住宿 | ' +
  'intensity 游玩强度 | weatherDocs 天气与证件';

const legSchema = obj({
  direction: enumOf(['outbound', 'return'], 'outbound 去程 | return 返程'),
  mode: enumOf(['train', 'flight'], 'train 高铁 | flight 飞机'),
  productId: str('车次号或航班号，必须来自 search_trains 或 search_flights 的结果，如 G66、CZ3106'),
  seatClass: str('席别或舱位代码，取查询结果中有票的 code：高铁 second/first/business，飞机 economy/premiumEconomy/business/first'),
  seatPref: nullableStr('座位偏好，如 靠过道、离卫生间近；没有时为 null'),
});

const slotSchema = obj({
  start: str('开始时刻 HH:mm'),
  end: nullableStr('结束时刻 HH:mm；没有时为 null'),
  kind: enumOf(SLOT_KINDS, 'attraction 游玩景点 | meal 用餐 | rest 休息或午睡 | medicine 吃药 | transit 路上 | hotel 回酒店 | free 自由活动'),
  attractionId: nullableStr('景点编号（kind 为 attraction 时必填，来自 search_attractions）；其他为 null'),
  text: str('这一项安排的简短说明，如 从午门进，沿中轴线慢慢走，神武门出'),
  walkLevel: nullableEnum(SLOT_WALK_LEVELS, '预计步行强度 low 轻松 | mid 适中 | high 较累；不填为 null（景点默认取数据中的强度）'),
  aids: arr(str('代步设施名称'), '要预订的代步设施名称，必须是该景点 aids 中的 name，如 八达岭北索道；不需要时为空数组'),
});

const daySchema = obj({
  date: str('日期 YYYY-MM-DD，必须在行程日期内'),
  title: str('当天标题，如 故宫·傍晚看降旗'),
  slots: arr(slotSchema, '当天的时间段，按时间顺序'),
});

const planSchema = obj(
  {
    legs: arr(legSchema, '往返大交通：去程必须有；有返程日期时必须有返程。每个方向一段'),
    serviceIds: arr(str('服务编号'), '预约的车站和机场服务编号（来自 list_services），只能是方案中用到的车站或机场的服务；接站专车不放这里'),
    pickup: obj(
      {
        type: enumOf(['family', 'car', 'none'], 'family 家人接站 | car 接站专车 | none 不安排接站'),
        serviceId: nullableStr('type 为 car 时填去程到达站或机场的接站专车编号（list_services 中 type 为 car 的服务）；其他为 null'),
      },
      '接站安排',
    ),
    hotel: {
      anyOf: [
        obj(
          {
            hotelId: str('酒店编号，来自 search_hotels'),
            roomTypeId: str('房型编号，来自该酒店 rooms 中的 id'),
          },
          '酒店和房型；间数和晚数由系统按人数和日期计算',
        ),
        { type: 'null' },
      ],
    },
    days: arr(daySchema, '每日行程，按日期顺序，可以包含到达日和返程日'),
  },
  '方案草稿：只写编号和每日安排；价格、出门时间、接站时间等由系统计算',
);

/** submit_plan 参数的严格 JSON Schema */
export const SUBMIT_PLAN_PARAMETERS: Json = obj({
  reply: str('给子女的回复：简短亲切；方案有调整时每处调整附一句原因，如 妈妈爬不了台阶，长城改为坐缆车上下'),
  plan: {
    anyOf: [planSchema, { type: 'null' }],
  },
  careQuestions: arr(
    obj({
      elderId: nullableStr('问的是哪位长辈（出行信息中的长辈 id）；问全体时为 null'),
      dimension: enumOf(CARE_DIMENSIONS, DIMENSION_DESC),
      text: str('追问，指明是哪位长辈，如 妈妈走路方便吗？'),
      options: arr(str('快捷选项'), '2～4 个快捷选项，如 走得动、膝盖不好、需要轮椅'),
    }),
    '关怀追问：只问尚不清楚又会影响方案的维度，最多 3 个，按影响大小排序；没有时为空数组',
  ),
  profileUpdates: arr(
    obj({
      op: enumOf(PROFILE_OPS, 'add 新增 | update 修改 | remove 删除'),
      id: nullableStr('修改或删除时填画像条目 id；新增时为 null'),
      elderId: nullableStr('哪位长辈（长辈 id）；适用于全体时为 null'),
      dimension: enumOf(CARE_DIMENSIONS, DIMENSION_DESC),
      text: str('画像内容，如 膝盖不好，爬不了台阶'),
    }),
    '从子女这轮的话里整理出的画像更新；没有时为空数组',
  ),
  destinationOptions: arr(
    obj({ city: str('目的地城市，来自 list_destinations'), reason: str('推荐理由，一两句话') }),
    '只在子女选择“让 AI 推荐”且还没选定目的地时给出 2～3 个；其他情况为空数组',
  ),
});
