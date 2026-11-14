import { ShopIcon } from '../components/PackageArt';
import type { ChildPageProps } from '../view';

/** 固定入口在还没有订单时也有可继续操作的内容。 */
export function EmptySection({ kind, state, nav }: ChildPageProps & { kind: 'trip' | 'care' }) {
  const planning = Boolean(state.request);
  return (
    <section className="cx-empty-section">
      <span className="cx-empty-art"><ShopIcon name={kind === 'care' ? 'heart' : 'route'} /></span>
      <h2>{kind === 'care' ? '一路的安心，会在这里' : '爸妈的下一程，从这里开始'}</h2>
      <p>{kind === 'care' ? '行程安排好后，在这里查看爸妈的出行进度、提醒和求助消息。' : '选一份适合的套餐，孝行陪你一起安排爸妈的出行。'}</p>
      <button className="cx-btn" type="button" onClick={() => nav.go(planning ? 'plan' : 'package')}>
        {planning ? '继续规划行程' : '去选套餐'}<ShopIcon name="arrow" />
      </button>
    </section>
  );
}
