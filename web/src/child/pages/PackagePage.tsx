// 套餐橱窗：目录来自服务端；已有订单时可浏览，通过提示保护正在进行的行程。
import '../plan/plan.css';
import './package.css';
import { useState } from 'react';
import { useCatalog, type CatalogPackage } from '../catalog';
import { CelebrationArt, GiftArt, ShopIcon } from '../components/PackageArt';
import { SavedProfilesSheet, useSavedProfiles } from '../plan/SavedProfiles';
import { Sheet } from '../plan/Sheet';
import { formPackageOf, PACKAGE_NAMES, type ChildPageProps, type PackageType } from '../view';

const TAGLINES: Readonly<Record<PackageType, string>> = {
  gift: '想去的远方，这次为他们安排。',
  visit: '让爸妈来看看你的生活',
};
const yuan = (n: number) => n.toLocaleString('zh-CN');

function PackageCard({ pkg, current, onChoose, onDetails }: {
  pkg: CatalogPackage;
  current: boolean;
  onChoose: () => void;
  onDetails: () => void;
}) {
  const gift = pkg.id === 'gift';
  return (
    <article className={`cx-shop-card ${gift ? 'is-gift' : 'is-visit'}${current ? ' is-current' : ''}`} aria-labelledby={`pkg-${pkg.id}-name`}>
      <div className="cx-shop-card-top">
        {!gift ? <span className="cx-shop-visit-art"><ShopIcon name="luggage" /></span> : null}
        <div className="cx-shop-card-heading">
          {gift ? <p className="cx-shop-kicker">把旅行送给爸妈</p> : null}
          <h3 id={`pkg-${pkg.id}-name`}>{pkg.name}</h3>
          {!gift ? <p className="cx-shop-tagline">{TAGLINES[pkg.id]}</p> : null}
        </div>
        {current ? <span className="cx-shop-current">当前套餐</span> : null}
        {gift ? <span className="cx-shop-gift-spot"><GiftArt /></span> : null}
      </div>
      {gift ? <p className="cx-shop-tagline">{TAGLINES[pkg.id]}</p> : null}
      {gift && pkg.includes.length ? (
        <ul className="cx-shop-perks" aria-label="套餐包含">
          {pkg.includes.slice(0, 3).map((item) => <li key={item}>{item}</li>)}
        </ul>
      ) : null}
      <div className="cx-shop-card-bottom">
        <button type="button" className="cx-shop-price-details" aria-label={`查看${pkg.name}的价格与包含内容`} aria-haspopup="dialog" onClick={onDetails}>
          <span className="cx-shop-price"><small>¥</small><strong>{yuan(pkg.startingPrice)}</strong><span>起</span></span>
          <span className="cx-shop-detail-hint">查看包含内容 <span aria-hidden="true">›</span></span>
        </button>
        <button type="button" className="cx-shop-choose" aria-label={`选择${pkg.name}`} onClick={onChoose}>
          选择<ShopIcon name="arrow" />
        </button>
      </div>
    </article>
  );
}

export function PackagePage({ state, nav }: ChildPageProps) {
  const { catalog, error, reload } = useCatalog();
  const saved = useSavedProfiles();
  const [savedOpen, setSavedOpen] = useState(false);
  const [details, setDetails] = useState<CatalogPackage | undefined>();
  const [blockedChoice, setBlockedChoice] = useState<PackageType | undefined>();
  const current = state.request ? formPackageOf(state, {}) : undefined;

  const choose = (id: PackageType) => {
    if (state.order) {
      setDetails(undefined);
      setBlockedChoice(id);
      return;
    }
    nav.go('form', { packageType: id });
  };

  if (!catalog) {
    return error ? (
      <div className="cx-center" role="alert">
        <p>套餐信息加载失败：{error}</p>
        <button type="button" className="cx-btn" onClick={reload}>重新加载</button>
      </div>
    ) : <p className="cx-center" role="status"><span className="cx-spinner" aria-hidden="true" />正在加载套餐…</p>;
  }

  const capabilities = catalog.packages[0]?.aiCapabilities ?? [];
  return (
    <div className="cx-package-page">
      <header className="cx-shop-header">
        <h1><span className="cx-shop-brand-star" aria-hidden="true" />孝行</h1>
        <button type="button" className="cx-shop-profiles" aria-haspopup="dialog" onClick={() => setSavedOpen(true)}>
          <ShopIcon name="user" />我的长辈
        </button>
      </header>
      <section className="cx-shop-hero" aria-label="孝行套餐介绍">
        <p className="cx-shop-hero-kicker">给爸妈，一份出发的心意</p>
        <h2>让那句等一等<br /><span>变成就出发</span></h2>
        <p className="cx-shop-hero-copy">行程安排好，家乡话一路陪着。</p>
        <CelebrationArt />
      </section>

      {state.order ? (
        <button type="button" className="cx-shop-trip-note" onClick={() => nav.go('trip')}>
          <ShopIcon name="shield" /><span>爸妈已有一份行程</span><strong>查看行程 <span aria-hidden="true">›</span></strong>
        </button>
      ) : state.request ? (
        <p className="cx-shop-planning-note" role="note">正在规划{PACKAGE_NAMES[state.request.packageType]}。重新选择并提交信息后，将重新规划。</p>
      ) : null}

      <div className="cx-shop-section-head"><h2>选一份心意</h2><p>两种陪伴，同样安心</p></div>
      {catalog.packages.length === 0 ? <p className="cx-shop-no-packages" role="status">套餐正在准备中，请稍后再来看看。</p> : catalog.packages.map((pkg) => (
        <PackageCard key={pkg.id} pkg={pkg} current={current === pkg.id} onChoose={() => choose(pkg.id)} onDetails={() => setDetails(pkg)} />
      ))}

      <p className="cx-shop-assurance"><ShopIcon name="shield" />家乡话陪伴 · 一路有回应</p>
      {capabilities.length > 0 ? (
        <details className="cx-shop-benefits">
          <summary><span><ShopIcon name="heart" />陪行服务包含什么</span><span className="cx-shop-chevron" aria-hidden="true">⌄</span></summary>
          <ul>{capabilities.map((item) => <li key={item.name}><h3>{item.name}</h3><p>{item.description}</p></li>)}</ul>
        </details>
      ) : null}
      <p className="cx-shop-demo">价格为演示数据，不发生真实扣款</p>

      {savedOpen ? <SavedProfilesSheet onClose={() => setSavedOpen(false)} onChange={saved.setElders} /> : null}
      {details ? (
        <Sheet id="cx-package-details" title={details.name} onClose={() => setDetails(undefined)} footer={<button type="button" className="cx-btn" aria-label={`选择${details.name}`} onClick={() => choose(details.id)}>选择</button>}>
          <div className="cx-shop-details">
            <p className="cx-shop-tagline">{TAGLINES[details.id]}</p>
            <p className="cx-shop-details-price"><small>¥</small>{yuan(details.startingPrice)}<span>起</span></p>
            {details.startingPriceNote ? <p>{details.startingPriceNote}</p> : null}
            <h3>适合这些时候</h3><p>{details.scenes.join('、')}</p>
            <h3>套餐包含</h3><ul>{details.includes.map((item) => <li key={item}><ShopIcon name="shield" />{item}</li>)}</ul>
            {details.optionalAddons?.length ? <><h3>可按需加入</h3><p>{details.optionalAddons.join('、')}</p></> : null}
            <p className="cx-shop-demo">价格为演示数据，不发生真实扣款</p>
          </div>
        </Sheet>
      ) : null}
      {blockedChoice ? (
        <Sheet id="cx-current-trip" title="先安心走好这一程" onClose={() => setBlockedChoice(undefined)} footer={
          <div className="cx-shop-protect-actions">
            <button type="button" className="cx-btn" onClick={() => { setBlockedChoice(undefined); nav.go('trip'); }}>查看当前行程</button>
            <button type="button" className="cx-btn cx-btn-ghost" onClick={() => setBlockedChoice(undefined)}>继续逛套餐</button>
          </div>
        }>
          <div className="cx-shop-protect">
            <span className="cx-shop-protect-icon"><ShopIcon name="shield" /></span>
            <p>爸妈已有一份{state.order?.packageName ?? '出行安排'}，正在为他们提供陪伴。</p>
            <p>目前一次可安排一份行程，暂时不能再次选购{PACKAGE_NAMES[blockedChoice]}。您可以继续了解套餐，当前行程会完整保留。</p>
          </div>
        </Sheet>
      ) : null}
    </div>
  );
}
