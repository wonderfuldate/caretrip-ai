// 费用明细（需求 3.2、3.7、8.1）：按品类列出分项（高铁票、机票、酒店、景点门票、代步设施、车站和机场服务、接站专车、
// AI 陪行服务），每个品类可展开看每一项的单价 × 数量和金额，最后是合计。
import type { LineItem } from '../../../../shared/types';
import { formatYuan } from '../../../../shared/order';
import { monthDayText } from '../../../../shared/text';
import { groupLineItems, unitText } from './logic';

export interface PlanDetailsProps {
  lineItems: readonly LineItem[];
  total: number;
}

export function PlanDetails({ lineItems, total }: PlanDetailsProps) {
  const groups = groupLineItems(lineItems);
  return (
    <section className="pl-sec" aria-labelledby="pl-items-title">
      <h3 className="pl-sec-title" id="pl-items-title">
        费用明细 <span className="cx-card-sub">共 {lineItems.length} 项</span>
      </h3>
      <div className="pl-groups">
        {groups.map((g) => (
          <details key={g.category} className="pl-group">
            <summary className="pl-group-sum">
              <span className="pl-group-name">{g.name}</span>
              <span className="pl-group-count">{g.items.length} 项</span>
              <span className="pl-group-amt">¥{formatYuan(g.subtotal)}</span>
            </summary>
            <ul className="pl-lines">
              {g.items.map((item, i) => (
                <li key={`${item.refId}-${i}`} className="pl-line">
                  <span className="pl-line-name">
                    {item.name}
                    {item.date ? <span className="cx-muted"> · {monthDayText(item.date)}</span> : null}
                  </span>
                  <span className="pl-line-unit">{unitText(item)}</span>
                  <span className="pl-line-amt">¥{formatYuan(item.amount)}</span>
                </li>
              ))}
            </ul>
          </details>
        ))}
      </div>
      <p className="pl-groups-total">
        <span>合计</span>
        <span className="pl-group-amt">¥{formatYuan(total)}</span>
      </p>
      <p className="cx-demo-note">价格为演示数据</p>
    </section>
  );
}
