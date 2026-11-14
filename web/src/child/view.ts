// 子女端的页面切换规则（纯函数，任务 9.1；design.md 组件 1）：以服务端状态为主、本地视图为辅。
//
// 服务端状态决定“阶段”（stageOf）：
//   套餐 / 行程 / 看护三个底部入口始终可访问；行程和看护在未下单时展示对应的引导。
//   empty      还没有提交出行信息          → 默认套餐页；填写页需要已选套餐
//   planning   已提交出行信息、还没有订单    → 默认对话规划页；可去：规划页、确认页（需已有方案且不在规划中）、填写页、套餐页（修改出行信息）
//   ordered    已支付、行程卡还没送出       → 默认确认页（9.3 在这里做送出）；套餐仅浏览，不重新填写
//   delivered  行程卡已送出               → 默认看护面板；套餐仅浏览，不重新填写
//
// 本地视图（ChildLocal）记录子女点过去的页面和当时的阶段（basis）。阶段变了（提交、支付、送出、一键重置，
// 或其他页面改了状态），本地视图作废，回到新阶段的默认页面；阶段没变时，只要本地视图在当前阶段可去，就显示它。
import type { DemoState, TripRequest } from '../../../shared/types';

export type PackageType = TripRequest['packageType'];

/** 子女端的页面 */
export type ChildView = 'loading' | 'package' | 'trip' | 'form' | 'plan' | 'confirm' | 'care';

/** 服务端状态所处的阶段 */
export type ChildStage = 'empty' | 'planning' | 'ordered' | 'delivered';

/** 本地视图：子女点过去的页面、当时的阶段、在套餐页选的套餐 */
export interface ChildLocal {
  want?: ChildView;
  basis?: ChildStage;
  /** 套餐页选择的套餐（填写页用；已有出行信息时没选就用出行信息里的） */
  packageType?: PackageType;
}

export const PACKAGE_NAMES: Readonly<Record<PackageType, string>> = { gift: '孝心旅行', visit: '探亲出行' };

/** 服务端状态所处的阶段；还没拿到快照时为 undefined */
export function stageOf(state: DemoState | undefined): ChildStage | undefined {
  if (!state) return undefined;
  if (state.order) return state.tripCard?.delivered ? 'delivered' : 'ordered';
  if (state.request) return 'planning';
  return 'empty';
}

const DEFAULT_VIEW: Readonly<Record<ChildStage, ChildView>> = {
  empty: 'package',
  planning: 'plan',
  ordered: 'confirm',
  delivered: 'care',
};

/** 填写页用的套餐：本地选择的优先，其次是已提交的出行信息 */
export function formPackageOf(state: DemoState | undefined, local: ChildLocal): PackageType | undefined {
  return local.packageType ?? state?.request?.packageType;
}

/** 某个页面在当前状态下能不能去 */
export function canShow(view: ChildView, state: DemoState | undefined, local: ChildLocal = {}): boolean {
  const stage = stageOf(state);
  if (stage === undefined) return view === 'loading';
  switch (view) {
    case 'loading':
      return false;
    case 'package':
    case 'trip':
    case 'care':
      return true;
    case 'form':
      return (stage === 'empty' || stage === 'planning') && formPackageOf(state, local) !== undefined;
    case 'plan':
      return stage === 'planning';
    case 'confirm':
      // 规划中（busy）或还没有方案时不能确认；已下单后确认页显示送出和订单详情
      return stage === 'planning' ? state!.plan !== undefined && state!.planning?.busy !== true : stage !== 'empty';
  }
}

/**
 * 当前要显示的页面：还没有快照时为 loading；本地视图的阶段与当前阶段相同且这个页面可去时显示它，否则显示当前阶段的默认页面。
 */
export function childViewOf(state: DemoState | undefined, local: ChildLocal = {}): ChildView {
  const stage = stageOf(state);
  if (stage === undefined) return 'loading';
  const want = local.want;
  if (want !== undefined && local.basis === stage && canShow(want, state, local)) return want;
  return DEFAULT_VIEW[stage];
}

/** 子女点去某个页面后的本地视图（basis 记为当前阶段）；packageType 不给时保留原来的选择 */
export function navigate(
  state: DemoState | undefined,
  local: ChildLocal,
  view: ChildView,
  options: { packageType?: PackageType } = {},
): ChildLocal {
  const packageType = options.packageType ?? local.packageType;
  const stage = stageOf(state);
  return {
    want: view,
    ...(stage !== undefined ? { basis: stage } : {}),
    ...(packageType !== undefined ? { packageType } : {}),
  };
}

/** 顶部导航栏的标题 */
export function titleOf(view: ChildView, state: DemoState | undefined, local: ChildLocal = {}): string {
  switch (view) {
    case 'loading':
      return '孝行';
    case 'package':
      return '孝行套餐';
    case 'trip':
      return state?.order ? titleOf('confirm', state, local) : state?.request ? 'AI 规划行程' : '我的行程';
    case 'form': {
      const p = formPackageOf(state, local);
      return p ? `${PACKAGE_NAMES[p]} · 填写信息` : '填写出行信息';
    }
    case 'plan':
      return 'AI 规划行程';
    case 'confirm': {
      const stage = stageOf(state);
      if (stage === 'ordered') return '送出行程卡';
      if (stage === 'delivered') return '订单详情';
      return '确认套餐';
    }
    case 'care':
      return '看护面板';
  }
}

/** 顶部返回按钮回到的页面；没有返回按钮时为 undefined */
export function backOf(view: ChildView, state: DemoState | undefined, local: ChildLocal = {}): ChildView | undefined {
  const target: ChildView | undefined =
    view === 'form' ? 'package' : view === 'plan' ? 'form' : view === 'confirm' && stageOf(state) === 'planning' ? 'plan' : undefined;
  return target !== undefined && canShow(target, state, local) ? target : undefined;
}

export interface ChildTab {
  view: ChildView;
  label: string;
}

/** 三个固定入口；未配置行程时由对应页面展示可继续操作的引导。 */
export function tabsOf(state: DemoState | undefined): ChildTab[] {
  if (!state) return [];
  return [
    { view: 'package', label: '套餐' },
    { view: 'trip', label: '行程' },
    { view: 'care', label: '看护' },
  ];
}

/** 填写属于选购流程；规划、确认和订单详情属于行程。 */
export function activeTabOf(view: ChildView): ChildView | undefined {
  if (view === 'package' || view === 'form') return 'package';
  if (view === 'trip' || view === 'plan' || view === 'confirm') return 'trip';
  return view === 'care' ? 'care' : undefined;
}

// ---------------------------------------------------------------------------
// 本地视图的保存（sessionStorage，每个标签页各自一份；刷新后回到原来的页面）
// ---------------------------------------------------------------------------

export const VIEW_STORAGE_KEY = 'xiaoxing.child.view';

const VIEWS: readonly ChildView[] = ['loading', 'package', 'trip', 'form', 'plan', 'confirm', 'care'];
const STAGES: readonly ChildStage[] = ['empty', 'planning', 'ordered', 'delivered'];

/** 解析保存的本地视图；内容不对时返回空的本地视图 */
export function parseLocal(raw: string | null | undefined): ChildLocal {
  if (!raw) return {};
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!v || typeof v !== 'object') return {};
  const o = v as Record<string, unknown>;
  const out: ChildLocal = {};
  if (typeof o.want === 'string' && (VIEWS as readonly string[]).includes(o.want)) out.want = o.want as ChildView;
  if (typeof o.basis === 'string' && (STAGES as readonly string[]).includes(o.basis)) out.basis = o.basis as ChildStage;
  if (o.packageType === 'gift' || o.packageType === 'visit') out.packageType = o.packageType;
  return out;
}

/** 子女端各页面拿到的导航 */
export interface ChildNav {
  /** 当前显示的页面 */
  view: ChildView;
  /** 去某个页面（只在当前阶段可去时生效，见 childViewOf） */
  go: (view: ChildView, options?: { packageType?: PackageType }) => void;
}

/** 子女端页面的公共属性：当前状态（已拿到快照）和导航 */
export interface ChildPageProps {
  state: DemoState;
  nav: ChildNav;
}
