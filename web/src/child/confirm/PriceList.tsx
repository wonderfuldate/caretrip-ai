// 按品类分组的分项价格 / 子订单列表（确认页和订单详情共用）：每组品类名、数量、小计，组内每项名称、日期、数量和金额。
import type { Plan } from '../../../../shared/types';
import { subOrderQtyText, subOrderWhen, unitPriceText, yuan, type PriceGroups } from './logic';

export interface PriceListProps {
  groups: PriceGroups;
  /** 用来补充每项的日期（大交通、酒店、服务、接站） */
  plan?: Pick<Plan, 'legs' | 'hotel' | 'services' | 'pickup'>;
  /** detail：订单详情（每项显示“已支付”）；preview：确认页 */
  variant: 'preview' | 'detail';
  /** 标题的 id 前缀，保证页面内唯一 */
  idPrefix: string;
}

export function PriceList({ groups, plan, variant, idPrefix }: PriceListProps) {
  return (
    <div className="cf-groups">
      {groups.groups.map((g) => {
        const headId = `${idPrefix}-${g.category}`;
        return (
          <section key={g.category} className="cf-group" aria-labelledby={headId}>
            <h3 className="cf-group-head" id={headId}>
              <span className="cf-group-name">{g.categoryName}</span>
              <span className="cf-group-count">{g.countText}</span>
              <span className="cf-group-amount">
                <span className="sr-only">小计</span>
                {yuan(g.amount)}
              </span>
            </h3>
            <ul className="cf-items">
              {g.items.map((s, i) => {
                const when = subOrderWhen(s, plan);
                const qty = subOrderQtyText(s);
                return (
                  <li key={`${s.refId}-${s.date ?? ''}-${i}`} className="cf-item">
                    <div className="cf-item-main">
                      <p className="cf-item-name">{s.name}</p>
                      <p className="cf-item-meta">
                        {when ? <span>{when}</span> : null}
                        {/* 名称里已写明数量（如酒店的 4 晚 × 1 间）时不再重复 */}
                        {s.name.includes(qty) ? null : <span>{qty}</span>}
                        {variant === 'detail' ? <span className="cf-paid">已支付</span> : null}
                      </p>
                    </div>
                    <div className="cf-item-price">
                      <p className="cf-item-amount">{yuan(s.amount)}</p>
                      {s.qty > 1 ? <p className="cf-item-unit">{unitPriceText(s)}</p> : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
