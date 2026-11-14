// 子订单与订单汇总（前后端共用的纯函数；需求 8.3、8.4，design.md 组件 8、Property 7）。
// 子订单由方案分项一一生成，金额原样沿用，所以子订单金额之和 = 方案合计：
// - 车票和机票：每段一个子订单，qty = 出行长辈人数（每位长辈一张票）；
// - 酒店：一个订单，qty = 晚数 × 间数，并写明 nights 和 rooms；
// - 门票：每个景点每位长辈一张（qty 1）；
// - 代步设施、每项车站和机场服务、接站专车、AI 陪行服务：各一个子订单。
import type { LineItem, Plan, SubOrder, SubOrderCategory } from './types';

/** 品类的展示顺序与名称（套餐确认页和订单详情页共用） */
export const SUB_ORDER_CATEGORIES: readonly SubOrderCategory[] = [
  'train',
  'flight',
  'hotel',
  'ticket',
  'aid',
  'service',
  'car',
  'aiService',
];

export const SUB_ORDER_CATEGORY_NAMES: Readonly<Record<SubOrderCategory, string>> = {
  train: '高铁票',
  flight: '机票',
  hotel: '酒店',
  ticket: '景点门票',
  aid: '代步设施',
  service: '车站和机场服务',
  car: '接站专车',
  aiService: 'AI 陪行服务',
};

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** 金额文字：整数不带小数，否则保留两位，如 9031、1862.49 */
export function formatYuan(amount: number): string {
  const n = round2(amount);
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

/** 子订单金额之和（两位小数） */
export function sumSubOrders(subOrders: readonly Pick<SubOrder, 'amount'>[]): number {
  return round2(subOrders.reduce((sum, s) => sum + s.amount, 0));
}

function subOrderName(item: LineItem, plan: Pick<Plan, 'legs'>): string {
  const categoryName = SUB_ORDER_CATEGORY_NAMES[item.category];
  if (item.category === 'train' || item.category === 'flight') {
    const leg = plan.legs.find((l) => l.mode === item.category && l.productId === item.refId);
    if (leg) return `${categoryName} ${leg.productId} ${leg.fromName}→${leg.toName} ${leg.seatClassName}`;
    return `${categoryName} ${item.name.replace(/^(去程|返程)\s*/, '')}`;
  }
  return item.name;
}

/**
 * 由方案生成子订单（Property 7）：方案分项一一对应一个子订单，顺序相同，单价、数量和金额原样沿用。
 * 品类名称见 SUB_ORDER_CATEGORY_NAMES；车票和机票的名称如 高铁票 G66 广州南站→北京西站 一等座；
 * 酒店订单带上方案中的晚数和间数。
 */
export function buildSubOrders(plan: Pick<Plan, 'legs' | 'hotel' | 'lineItems'>): SubOrder[] {
  return plan.lineItems.map((item) => {
    const sub: SubOrder = {
      category: item.category,
      categoryName: SUB_ORDER_CATEGORY_NAMES[item.category],
      refId: item.refId,
      name: subOrderName(item, plan),
      unitPrice: item.unitPrice,
      qty: item.qty,
      amount: item.amount,
      ...(item.date !== undefined ? { date: item.date } : {}),
    };
    if (item.category === 'hotel' && plan.hotel && plan.hotel.hotelId === item.refId) {
      sub.nights = plan.hotel.nights;
      sub.rooms = plan.hotel.rooms;
    }
    return sub;
  });
}

export interface OrderSummaryRow {
  category: SubOrderCategory;
  categoryName: string;
  /** 该品类的子订单个数 */
  orders: number;
  /** 数量合计：车票、机票、门票和代步设施为张数，酒店为 晚数 × 间数，其余为次数 */
  qty: number;
  /** 展示用的数量，如 2 张、1 个订单（4 晚 × 1 间）、4 项 */
  countText: string;
  /** 该品类金额合计（两位小数） */
  amount: number;
}

export interface OrderSummary {
  /** 按 SUB_ORDER_CATEGORIES 的顺序，只列出有子订单的品类 */
  rows: OrderSummaryRow[];
  /** 子订单总数 */
  orders: number;
  /** 子订单金额之和（两位小数） */
  total: number;
}

function countTextOf(category: SubOrderCategory, items: readonly SubOrder[], qty: number): string {
  switch (category) {
    case 'train':
    case 'flight':
    case 'ticket':
    case 'aid':
      return `${qty} 张`;
    case 'hotel': {
      const only = items.length === 1 ? items[0] : undefined;
      return only?.nights !== undefined && only.rooms !== undefined
        ? `1 个订单（${only.nights} 晚 × ${only.rooms} 间）`
        : `${items.length} 个订单`;
    }
    case 'car':
      return `${items.length} 个订单`;
    case 'service':
    case 'aiService':
      return `${items.length} 项`;
  }
}

/** 订单详情页的按品类汇总：每个品类的子订单个数、数量和金额（需求 8.4） */
export function orderSummary(subOrders: readonly SubOrder[]): OrderSummary {
  const rows: OrderSummaryRow[] = [];
  for (const category of SUB_ORDER_CATEGORIES) {
    const items = subOrders.filter((s) => s.category === category);
    if (items.length === 0) continue;
    const qty = items.reduce((n, s) => n + s.qty, 0);
    rows.push({
      category,
      categoryName: SUB_ORDER_CATEGORY_NAMES[category],
      orders: items.length,
      qty,
      countText: countTextOf(category, items, qty),
      amount: sumSubOrders(items),
    });
  }
  return { rows, orders: subOrders.length, total: sumSubOrders(subOrders) };
}
