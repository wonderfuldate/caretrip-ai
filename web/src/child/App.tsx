// 子女端骨架（任务 9.1）：顶部导航栏、页面区、底部 Tab。
// 显示哪个页面由 childViewOf(服务端状态, 本地视图) 决定（规则见 view.ts）：以服务端状态为主、本地视图为辅。
// 本地视图存 sessionStorage，刷新后回到原来的页面。
// “填入示例信息”（演示控制条或填写页的链接）发出 xiaoxing:sample 事件，这里统一处理：把示例写成草稿并打开填写页。
import './child.css';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { getStateSync, useDemoState } from '../common';
import { onSampleFilled } from '../demo/sample';
import { NavBar } from './components/NavBar';
import { TabBar } from './components/TabBar';
import { inputToForm, requestKey, saveDraft, type StorageLike } from './form';
import { CallAlert } from './care/CallAlert';
import { CarePage } from './pages/CarePage';
import { ConfirmPage } from './pages/ConfirmPage';
import { EmptySection } from './pages/EmptySection';
import { PackagePage } from './pages/PackagePage';
import { PlanPage } from './pages/PlanPage';
import { TripFormPage } from './pages/TripFormPage';
import {
  backOf,
  childViewOf,
  formPackageOf,
  navigate,
  parseLocal,
  stageOf,
  tabsOf,
  titleOf,
  VIEW_STORAGE_KEY,
  type ChildLocal,
  type ChildNav,
  type ChildView,
  type PackageType,
} from './view';

function storageOf(kind: 'localStorage' | 'sessionStorage'): StorageLike | undefined {
  try {
    return window[kind];
  } catch {
    return undefined;
  }
}

function loadLocal(): ChildLocal {
  try {
    return parseLocal(storageOf('sessionStorage')?.getItem(VIEW_STORAGE_KEY));
  } catch {
    return {};
  }
}

export function App() {
  const { state, connected, retries, error, reconnect } = useDemoState();
  const [local, setLocal] = useState<ChildLocal>(loadLocal);
  /** 填入示例后加一，让填写页重新读取草稿 */
  const [formKey, setFormKey] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      storageOf('sessionStorage')?.setItem(VIEW_STORAGE_KEY, JSON.stringify(local));
    } catch {
      // 忽略
    }
  }, [local]);

  // 导航时读取最新的状态（提交、支付等请求返回时，快照可能刚刚更新）
  const go = useCallback((view: ChildView, options?: { packageType?: PackageType }) => {
    setLocal((prev) => navigate(getStateSync().getView().state, prev, view, options));
  }, []);

  useEffect(
    () =>
      onSampleFilled((sample: unknown) => {
        const current = getStateSync().getView().state;
        const stage = stageOf(current);
        // 已下单后不再改出行信息
        if (stage === 'ordered' || stage === 'delivered') return;
        const request = sample && typeof sample === 'object' ? (sample as { request?: unknown }).request : undefined;
        if (!request || typeof request !== 'object') return;
        const form = inputToForm(request);
        const basedOn = requestKey(current?.request);
        saveDraft(storageOf('localStorage'), basedOn !== undefined ? { form, basedOn } : { form });
        setFormKey((k) => k + 1);
        setLocal((prev) => navigate(current, prev, 'form', { packageType: form.packageType }));
      }),
    [],
  );

  const view = childViewOf(state, local);

  // 换页面时回到顶部（滚动容器是 PhoneFrame 的 .pf-screen）
  useEffect(() => {
    const screen = rootRef.current?.closest('.pf-screen');
    if (screen) screen.scrollTop = 0;
  }, [view]);

  const nav: ChildNav = useMemo(() => ({ view, go }), [view, go]);
  const back = backOf(view, state, local);
  const tabs = tabsOf(state);

  let page: ReactNode;
  if (!state) {
    page = error ? (
      <div className="cx-center" role="alert">
        <p>暂时连不上孝行服务：{error}</p>
        <button
          type="button"
          className="cx-btn"
          onClick={() => {
            reconnect();
            void getStateSync().refresh();
          }}
        >
          重新连接
        </button>
      </div>
    ) : (
      <p className="cx-center" role="status">
        <span className="cx-spinner" aria-hidden="true" />
        正在连接…
      </p>
    );
  } else {
    switch (view) {
      case 'package':
        page = <PackagePage state={state} nav={nav} />;
        break;
      case 'trip':
        page = state.order ? <ConfirmPage state={state} nav={nav} /> : state.request ? <PlanPage state={state} nav={nav} /> : <EmptySection kind="trip" state={state} nav={nav} />;
        break;
      case 'form':
        page = <TripFormPage key={formKey} state={state} nav={nav} packageType={formPackageOf(state, local) ?? 'gift'} />;
        break;
      case 'plan':
        page = <PlanPage state={state} nav={nav} />;
        break;
      case 'confirm':
        page = <ConfirmPage state={state} nav={nav} />;
        break;
      case 'care':
        page = state.order ? <CarePage state={state} nav={nav} /> : <EmptySection kind="care" state={state} nav={nav} />;
        break;
      default:
        page = null;
    }
  }

  return (
    <div className="cx-app" ref={rootRef} data-view={view}>
      {view !== 'package' ? <NavBar title={titleOf(view, state, local)} onBack={back ? () => go(back) : undefined} /> : null}
      <CallAlert />
      {state && !connected ? (
        <p className="cx-banner" role="status">
          {retries > 0 ? `连接断开，正在重连（第 ${retries} 次）…` : '正在连接…'}
        </p>
      ) : null}
      <main className="cx-main">{page}</main>
      <TabBar tabs={tabs} current={view} onSelect={(v) => go(v)} />
    </div>
  );
}
