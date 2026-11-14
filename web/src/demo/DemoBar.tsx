// 演示控制条（design.md 组件 1；需求 20.1～20.3、20.5、20.6、20.8、21.5、21.6）。
// 默认隐藏：右下角一个半透明小按钮，点开后是控制面板（宽屏时在手机画框右侧，窄屏时为底部抽屉）。
// 快捷键 ` 或 Ctrl+Shift+D 切换；展开状态和各小节的折叠状态记在 localStorage。
// 放在 PhoneFrame 外面（与 PhoneFrame 同级），样式都限定在 .demo-bar 下，不影响长辈端的大字样式。
import './demo-bar.css';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { DemoState, MemoryResponse, PhotoAskResponse, PhotoPreset, PhotoPresetsResponse } from '../../../shared/types';
import { api, errorMessage, getStateSync, LONG_TIMEOUT_MS, useDemoNow, useDemoState } from '../common';
import {
  attractionOptions,
  callRows,
  currentModelOf,
  DEFAULT_DELAY_MIN,
  eventsBlockedReason,
  featureLabel,
  formatCallTime,
  formatDemoClock,
  formatPresetTime,
  isPresetPast,
  isToggleShortcut,
  isTypingElement,
  legLabel,
  legProgressText,
  MAX_DELAY_MIN,
  modelOptions,
  nextStepOf,
  parseDelayMinutes,
  photoBlockedReason,
  photoResultToast,
  presetsKey,
  PROVIDER_LABELS,
  resolveLegIndex,
  sourceLabel,
  SPEED_OPTIONS,
  speedLabel,
  stepButtons,
  type ClockInfoResponse,
  type EventResponse,
  type FeatureModel,
  type ModelsResponse,
  type OverrideResponse,
  type PresetItem,
  type ResetResponse,
} from './logic';
import { fillSample } from './sample';

export interface DemoBarProps {
  side: 'child' | 'elder';
}

type SectionKey = 'clock' | 'events' | 'demo' | 'models' | 'calls';
type Sections = Record<SectionKey, boolean>;

const DEFAULT_SECTIONS: Sections = { clock: true, events: true, demo: true, models: false, calls: false };
const SECTIONS_KEY = 'xiaoxing.demoBar.sections';
const openKey = (side: DemoBarProps['side']) => `xiaoxing.demoBar.${side}.open`;
const MODELS_POLL_MS = 3000;
const TOAST_MS = 4000;
const RESET_CONFIRM_MS = 4000;

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // 无痕模式等情况下写不进去，忽略
  }
}

function readSections(): Sections {
  const raw = readStorage(SECTIONS_KEY);
  if (!raw) return DEFAULT_SECTIONS;
  try {
    const parsed = JSON.parse(raw) as Partial<Record<SectionKey, unknown>>;
    const out = { ...DEFAULT_SECTIONS };
    for (const k of Object.keys(DEFAULT_SECTIONS) as SectionKey[]) {
      if (typeof parsed[k] === 'boolean') out[k] = parsed[k] as boolean;
    }
    return out;
  } catch {
    return DEFAULT_SECTIONS;
  }
}

type ToastKind = 'ok' | 'info' | 'error';
interface Toast {
  id: number;
  kind: ToastKind;
  text: string;
}
/** 操作的结果：文字，或带类型的提示 */
type RunResult = string | { text: string; kind?: ToastKind } | void;
type Run = (key: string, fn: () => Promise<RunResult>) => Promise<void>;

interface SectionProps {
  state: DemoState | undefined;
  run: Run;
  busy: string | null;
}

// ---------------------------------------------------------------------------
// 时钟
// ---------------------------------------------------------------------------

function ClockSection({ state, run, busy }: SectionProps) {
  const now = useDemoNow(1000);
  const speed = state?.clock.speed;
  const [presets, setPresets] = useState<PresetItem[] | null>(null);
  const [presetError, setPresetError] = useState<string>();
  const [reloadTick, setReloadTick] = useState(0);
  const key = presetsKey(state);

  useEffect(() => {
    let alive = true;
    api
      .get<ClockInfoResponse>('/api/demo/presets')
      .then((r) => {
        if (!alive) return;
        setPresets(r.presets);
        setPresetError(undefined);
      })
      .catch((err) => {
        if (alive) setPresetError(errorMessage(err));
      });
    return () => {
      alive = false;
    };
  }, [key, reloadTick]);

  const setSpeed = (value: number) =>
    run(`speed:${value}`, async () => {
      await api.post<ClockInfoResponse>('/api/demo/clock', { action: 'speed', speed: value });
      return `倍速已改为 ${value === 0 ? '暂停' : speedLabel(value)}`;
    });

  const jump = (p: PresetItem) =>
    run(`jump:${p.key}`, async () => {
      const r = await api.post<ClockInfoResponse>('/api/demo/clock', { action: 'jump', preset: p.key });
      setPresets(r.presets);
      const skipped = r.skipped?.length ?? 0;
      return `已跳到「${p.label}」${formatPresetTime(p.at)}${skipped > 0 ? `，跳过 ${skipped} 条提醒` : ''}`;
    });

  return (
    <>
      <p className="db-clock">
        <span className="db-clock-time">{formatDemoClock(now)}</span>
        <span className={`db-badge${speed === 0 ? ' db-badge-warn' : ''}`}>{speedLabel(speed)}</span>
      </p>
      <div className="db-row" role="group" aria-label="倍速">
        {SPEED_OPTIONS.map((o) => (
          <button
            key={o.speed}
            type="button"
            aria-pressed={speed === o.speed}
            disabled={busy !== null || !state}
            onClick={() => void setSpeed(o.speed)}
          >
            {o.label}
          </button>
        ))}
      </div>
      <p className="db-label">跳到预设时间点</p>
      {presetError ? (
        <p className="db-hint db-hint-error">
          预设时间点获取失败：{presetError}{' '}
          <button type="button" className="db-link" onClick={() => setReloadTick((t) => t + 1)}>
            重试
          </button>
        </p>
      ) : null}
      {presets ? (
        <ul className="db-presets">
          {presets.map((p) => (
            <li key={p.key}>
              <button
                type="button"
                className={isPresetPast(p.at, now) ? 'db-past' : undefined}
                disabled={busy !== null}
                onClick={() => void jump(p)}
              >
                <span>{p.label}</span>
                <span className="db-muted">{formatPresetTime(p.at)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : presetError ? null : (
        <p className="db-hint">正在读取…</p>
      )}
      {presets && !state?.tripCard ? <p className="db-hint">支付生成行程卡后会出现更多时间点</p> : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// 事件
// ---------------------------------------------------------------------------

function EventsSection({ state, run, busy }: SectionProps) {
  const card = state?.tripCard;
  const legs = card?.legs ?? [];
  const blocked = eventsBlockedReason(state);
  const [legChoice, setLegChoice] = useState<number | null>(null);
  const [delayRaw, setDelayRaw] = useState(String(DEFAULT_DELAY_MIN));
  const [attractionId, setAttractionId] = useState('');
  const attractions = useMemo(() => attractionOptions(card), [card]);

  // 换了订单（重置、重新下单）时回到默认段
  const orderId = card?.orderId;
  useEffect(() => {
    setLegChoice(null);
    setAttractionId('');
  }, [orderId]);

  const legIndex = resolveLegIndex(legs, legChoice);
  const leg = legIndex >= 0 ? legs[legIndex] : undefined;
  const delay = parseDelayMinutes(delayRaw);
  const disabled = busy !== null || !card;

  const send = (event: Record<string, unknown> & { type: string }, fallback: string) =>
    run(`event:${event.type}`, async () => {
      const r = await api.post<EventResponse>('/api/demo/event', event);
      const text = r.entry?.text ?? fallback;
      return { text, kind: event.type === 'location' && !r.advanced ? 'info' : 'ok' };
    });

  const legEvent = <T extends string>(type: T) => (leg ? { type, legIndex } : { type });

  if (!card) {
    return <p className="db-hint">{blocked}</p>;
  }

  const next = leg ? nextStepOf(leg) : undefined;

  return (
    <>
      {leg ? (
        <>
          <label className="db-field">
            <span>行程段</span>
            <select value={legIndex} disabled={disabled} onChange={(e) => setLegChoice(Number(e.target.value))}>
              {legs.map((l, i) => (
                <option key={l.legId} value={i}>
                  {legLabel(l)}
                </option>
              ))}
            </select>
          </label>
          <p className="db-hint">
            当前：{legProgressText(leg)}
            {leg.delayMin > 0 ? `，已晚点 ${leg.delayMin} 分钟` : ''}
          </p>
          {card.locationConsent !== true ? (
            <p className="db-hint db-hint-warn">长辈未同意共享位置：位置事件只记录，不推进步骤</p>
          ) : null}
          <div className="db-row">
            <button
              type="button"
              className="db-primary"
              disabled={disabled || next === undefined}
              onClick={() => next !== undefined && void send({ type: 'location', legIndex, step: next }, '位置事件已发送')}
            >
              下一步 →
            </button>
          </div>
          <div className="db-steps" role="group" aria-label="陪行步骤">
            {stepButtons(leg).map((b) => (
              <button
                key={b.step}
                type="button"
                className={`db-step db-step-${b.status}`}
                aria-current={b.status === 'current' ? 'step' : undefined}
                disabled={disabled}
                onClick={() => void send({ type: 'location', legIndex, step: b.step }, '位置事件已发送')}
              >
                {b.status === 'done' ? '✓ ' : ''}
                {b.label}
              </button>
            ))}
          </div>
          <form
            className="db-row"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              if (delay.ok) void send({ type: 'delay', legIndex, minutes: delay.minutes }, '晚点事件已发送');
            }}
          >
            <label className="db-inline">
              <span>晚点</span>
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={MAX_DELAY_MIN}
                step={1}
                value={delayRaw}
                aria-invalid={!delay.ok}
                onChange={(e) => setDelayRaw(e.target.value)}
              />
              <span>分钟</span>
            </label>
            <button type="submit" disabled={disabled || !delay.ok}>
              触发晚点
            </button>
          </form>
          {!delay.ok ? <p className="db-hint db-hint-error">{delay.error}</p> : null}
        </>
      ) : (
        <p className="db-hint">{blocked}</p>
      )}
      <div className="db-row">
        <button type="button" disabled={disabled} onClick={() => void send(legEvent('arriving'), '即将到站')}>
          即将到站
        </button>
        <button type="button" disabled={disabled} onClick={() => void send({ type: 'met' }, '已会合')}>
          与接站人会合
        </button>
        <button type="button" disabled={disabled} onClick={() => void send({ type: 'checkin' }, '已入住')}>
          入住酒店
        </button>
      </div>
      <div className="db-row">
        <select
          aria-label="到达哪个景点"
          value={attractionId}
          disabled={disabled}
          onChange={(e) => setAttractionId(e.target.value)}
        >
          <option value="">（不指定景点）</option>
          {attractions.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={disabled}
          onClick={() => void send(attractionId ? { type: 'attraction', attractionId } : { type: 'attraction' }, '已到达景点')}
        >
          到达景点
        </button>
        <button type="button" disabled={disabled} onClick={() => void send({ type: 'hotel' }, '已返回酒店')}>
          返回酒店
        </button>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// 演示：填入示例信息、一键重置
// ---------------------------------------------------------------------------

/** 拍照问路（预置照片）：点一张 → POST /api/elder/photo { presetId }，长辈端整屏显示回答，提示条显示结果 */
function PhotoPresets({ state, run, busy }: SectionProps) {
  const [presets, setPresets] = useState<PhotoPreset[]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let alive = true;
    api.get<PhotoPresetsResponse>('/api/elder/photo/presets').then(
      (r) => alive && setPresets(r.presets),
      (err: unknown) => alive && setError(errorMessage(err)),
    );
    return () => {
      alive = false;
    };
  }, []);
  const blocked = photoBlockedReason(state);
  if (error) return <p className="db-hint db-hint-error">读取预置照片失败：{error}</p>;
  if (!presets) return <p className="db-hint">正在读取预置照片…</p>;
  if (presets.length === 0) return <p className="db-hint">拍照问路暂无预置照片，请补齐演示图片素材；长辈端仍可上传照片问路。</p>;
  return (
    <>
      <span className="db-label">拍照问路（预置照片）</span>
      <div className="db-photos">
        {presets.map((p) => (
          <button
            key={p.id}
            type="button"
            title={p.title}
            disabled={busy !== null || blocked !== undefined}
            onClick={() =>
              void run(`photo:${p.id}`, async () =>
                photoResultToast(await api.post<PhotoAskResponse>('/api/elder/photo', { presetId: p.id }, { timeoutMs: LONG_TIMEOUT_MS })),
              )
            }
          >
            <img src={p.url} alt="" loading="lazy" />
            <span>{busy === `photo:${p.id}` ? '正在识别…' : p.title}</span>
          </button>
        ))}
      </div>
      {blocked ? <p className="db-hint">{blocked}</p> : null}
    </>
  );
}

function DemoSection({ state, side, run, busy }: SectionProps & { side: DemoBarProps['side'] }) {
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!confirming) return;
    const id = setTimeout(() => setConfirming(false), RESET_CONFIRM_MS);
    return () => clearTimeout(id);
  }, [confirming]);

  const reset = () => {
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    void run('reset', async () => {
      const t0 = performance.now();
      const r = await api.post<ResetResponse>('/api/demo/reset');
      await getStateSync().refresh();
      const ms = Math.round(performance.now() - t0);
      return `已重置（${ms} ms），时钟回到 ${formatPresetTime(r.demoNow)}`;
    });
  };

  return (
    <>
      <div className="db-row">
        {side === 'child' ? (
          <button
            type="button"
            disabled={busy !== null}
            onClick={() =>
              void run('sample', async () => {
                const s = await fillSample();
                return `已填入示例信息：${s.title}`;
              })
            }
          >
            填入示例信息
          </button>
        ) : null}
        <button
          type="button"
          className={confirming ? 'db-danger-solid' : 'db-danger'}
          disabled={busy !== null}
          onClick={reset}
        >
          {busy === 'reset' ? '正在重置…' : confirming ? '确认重置？再点一次' : '一键重置'}
        </button>
        {confirming ? (
          <button type="button" onClick={() => setConfirming(false)}>
            取消
          </button>
        ) : null}
      </div>
      <p className="db-hint">
        {side === 'child' ? '“填入示例信息”填入演示故事的长辈、行程和接站信息。' : '“填入示例信息”请在子女端使用。'}
        重置会清空订单、对话、画像、通知和事件，两个页面一起回到初始状态。
      </p>
      <PhotoPresets state={state} run={run} busy={busy} />
      <MemoryButton state={state} run={run} busy={busy} />
    </>
  );
}

/** 生成回忆短片（任务 13.2）：POST /api/memory/generate（最多等 90 秒），两端页面随状态显示；没有行程卡时禁用 */
function MemoryButton({ state, run, busy }: SectionProps) {
  const noCard = !state?.tripCard;
  const generating = state?.memory?.status === 'generating';
  return (
    <>
      <div className="db-row">
        <button
          type="button"
          disabled={busy !== null || noCard || generating}
          onClick={() =>
            void run('memory', async () => {
              const r = await api.post<MemoryResponse>('/api/memory/generate', {}, { timeoutMs: 90_000 });
              const m = r.memory!;
              return `已生成回忆短片：${m.scenes.length} 个场景，约 ${Math.round(m.totalMs / 1000)} 秒，用时 ${((m.genMs ?? 0) / 1000).toFixed(1)} 秒`;
            })
          }
        >
          {busy === 'memory' || generating ? '正在生成回忆短片…' : '生成回忆短片'}
        </button>
      </div>
      {noCard ? <p className="db-hint">送出行程卡后才能生成回忆短片。</p> : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// 模型与调用记录
// ---------------------------------------------------------------------------

function useModelsInfo(enabled: boolean) {
  const [info, setInfo] = useState<ModelsResponse>();
  const [error, setError] = useState<string>();
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    try {
      const r = await api.get<ModelsResponse>('/api/models', { timeoutMs: 8000 });
      if (!alive.current) return;
      setInfo(r);
      setError(undefined);
    } catch (err) {
      if (alive.current) setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void reload();
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') void reload();
    }, MODELS_POLL_MS);
    return () => clearInterval(id);
  }, [enabled, reload]);

  return { info, error, reload };
}

function ModelRow({ f, models, run, busy, reload }: { f: FeatureModel; models: string[] | null; reload: () => Promise<void> } & Omit<SectionProps, 'state'>) {
  const label = featureLabel(f.feature);
  const current = currentModelOf(f);
  const isSpeech = f.kind === 'asr' || f.kind === 'tts';
  const [custom, setCustom] = useState(current);
  useEffect(() => setCustom(current), [current]);

  const override = (model: string | null) =>
    run(`model:${f.feature}`, async () => {
      const r = await api.post<OverrideResponse>('/api/models/override', { feature: f.feature, model });
      await reload();
      const now = currentModelOf(r.resolved);
      if (model === null) return `${label}已恢复为 ${now}`;
      if (r.resolved.available === false) return { text: `${label}已切换为 ${now}（不在可用模型列表中）`, kind: 'info' };
      return `${label}已切换为 ${now}`;
    });

  const options = modelOptions(f, models);
  const useInput = !isSpeech && models === null;

  return (
    <li className={`db-model${f.available === false ? ' db-model-bad' : ''}`}>
      <div className="db-model-head">
        <span className="db-model-name">{label}</span>
        <span className={`db-badge${f.source === 'override' ? ' db-badge-info' : ''}`}>{sourceLabel(f.source)}</span>
        {f.available === false ? <span className="db-badge db-badge-error">不在可用列表</span> : null}
        {f.source === 'override' ? (
          <button type="button" className="db-link" disabled={busy !== null} onClick={() => void override(null)}>
            恢复
          </button>
        ) : null}
      </div>
      {useInput ? (
        <form
          className="db-row"
          onSubmit={(e) => {
            e.preventDefault();
            const v = custom.trim();
            if (v && v !== current) void override(v);
          }}
        >
          <input
            type="text"
            aria-label={`${label}使用的模型`}
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            spellCheck={false}
          />
          <button type="submit" disabled={busy !== null || custom.trim() === '' || custom.trim() === current}>
            切换
          </button>
        </form>
      ) : (
        <select
          aria-label={`${label}使用的${isSpeech ? '提供方' : '模型'}`}
          value={current}
          disabled={busy !== null}
          onChange={(e) => {
            if (e.target.value !== current) void override(e.target.value);
          }}
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      )}
    </li>
  );
}

function ModelsSection({ info, error, reload, run, busy }: { info?: ModelsResponse; error?: string; reload: () => Promise<void> } & Omit<SectionProps, 'state'>) {
  if (!info) return <p className={`db-hint${error ? ' db-hint-error' : ''}`}>{error ? `读取模型信息失败：${error}` : '正在读取…'}</p>;
  const { available, speech } = info;
  return (
    <>
      {available.models === null ? (
        <p className="db-hint db-hint-error">模型列表获取失败{available.error ? `：${available.error}` : ''}（可手动输入模型）</p>
      ) : (
        <p className="db-hint">
          可用模型 {available.models.length} 个{available.fetchedAt ? `（获取于 ${formatCallTime(available.fetchedAt)}）` : ''}
        </p>
      )}
      {error ? <p className="db-hint db-hint-error">刷新失败：{error}</p> : null}
      <ul className="db-models">
        {info.features.map((f) => (
          <ModelRow key={f.feature} f={f} models={available.models} run={run} busy={busy} reload={reload} />
        ))}
      </ul>
      {speech ? (
        <p className="db-hint">
          识别：{PROVIDER_LABELS[speech.asr.provider] ?? speech.asr.provider}
          {speech.asr.provider === 'sensevoice' ? (speech.asr.modelReady === false ? '（本地模型未就绪）' : '（本地模型已就绪）') : ''}
          ；合成：{PROVIDER_LABELS[speech.tts.provider] ?? speech.tts.provider}，语速 {speech.tts.rate}
        </p>
      ) : null}
      <p className="db-hint">切换从下一次调用起生效，无需重启服务。</p>
    </>
  );
}

function CallsSection({ info, error }: { info?: ModelsResponse; error?: string }) {
  if (!info) return <p className={`db-hint${error ? ' db-hint-error' : ''}`}>{error ? `读取调用记录失败：${error}` : '正在读取…'}</p>;
  const rows = callRows(info.calls);
  if (rows.length === 0) return <p className="db-hint">还没有模型或语音调用</p>;
  return (
    <ol className="db-calls">
      {rows.map((r) => (
        <li key={r.id} className={r.ok ? undefined : 'db-call-bad'}>
          <div className="db-call-main">
            <span className={r.ok ? 'db-ok' : 'db-bad'} aria-label={r.ok ? '成功' : '失败'}>
              {r.ok ? '✓' : '✗'}
            </span>
            <span className="db-muted">{r.time}</span>
            <span>{r.featureLabel}</span>
            <span className="db-call-model" title={r.model}>
              {r.model}
            </span>
            <span className="db-muted">{r.ms}</span>
          </div>
          {r.error ? (
            <div className="db-call-error" title={r.errorFull}>
              {r.error}
            </div>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

// ---------------------------------------------------------------------------
// 控制条
// ---------------------------------------------------------------------------

function Section({
  id,
  title,
  open,
  onToggle,
  children,
}: {
  id: SectionKey;
  title: string;
  open: boolean;
  onToggle: (id: SectionKey, open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <details className="db-section" open={open} onToggle={(e) => onToggle(id, (e.currentTarget as HTMLDetailsElement).open)}>
      <summary>{title}</summary>
      {open ? <div className="db-section-body">{children}</div> : null}
    </details>
  );
}

function Panel({ side, onClose }: DemoBarProps & { onClose: () => void }) {
  const { state, connected } = useDemoState();
  const [sections, setSections] = useState<Sections>(readSections);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast>();
  const toastSeq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast((t) => (t?.id === toast.id ? undefined : t)), TOAST_MS);
    return () => clearTimeout(id);
  }, [toast]);

  const onToggle = useCallback((id: SectionKey, open: boolean) => {
    setSections((s) => {
      if (s[id] === open) return s;
      const next = { ...s, [id]: open };
      writeStorage(SECTIONS_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  const run: Run = useCallback(async (key, fn) => {
    setBusy(key);
    try {
      const r = await fn();
      if (!mounted.current) return;
      const t = typeof r === 'string' ? { text: r, kind: 'ok' as const } : r ? { text: r.text, kind: r.kind ?? 'ok' } : undefined;
      if (t) setToast({ id: ++toastSeq.current, ...t });
      // WebSocket 会推送新快照，这里再补拉一次，避免连接刚好断开时界面不更新
      void getStateSync().refresh();
    } catch (err) {
      if (mounted.current) setToast({ id: ++toastSeq.current, kind: 'error', text: errorMessage(err) });
    } finally {
      if (mounted.current) setBusy(null);
    }
  }, []);

  const models = useModelsInfo(sections.models || sections.calls);
  const props: SectionProps = { state, run, busy };

  return (
    <aside
      id="demo-bar-panel"
      className="demo-bar-panel"
      aria-label="演示控制条"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="db-header">
        <span className="db-title">演示控制 · {side === 'child' ? '子女端' : '长辈端'}</span>
        <span className={`db-dot${connected ? ' db-dot-on' : ''}`}>{connected ? '已连接' : '未连接'}</span>
        <button type="button" className="db-close" onClick={onClose}>
          收起
        </button>
      </header>
      <div className="db-toast-slot" role="status" aria-live="polite">
        {toast ? <p className={`db-toast db-toast-${toast.kind}`}>{toast.text}</p> : null}
      </div>
      <div className="db-body">
        <Section id="clock" title="时钟" open={sections.clock} onToggle={onToggle}>
          <ClockSection {...props} />
        </Section>
        <Section id="events" title="事件" open={sections.events} onToggle={onToggle}>
          <EventsSection {...props} />
        </Section>
        <Section id="demo" title="演示" open={sections.demo} onToggle={onToggle}>
          <DemoSection {...props} side={side} />
        </Section>
        <Section id="models" title="模型" open={sections.models} onToggle={onToggle}>
          <ModelsSection info={models.info} error={models.error} reload={models.reload} run={run} busy={busy} />
        </Section>
        <Section id="calls" title="调用记录" open={sections.calls} onToggle={onToggle}>
          <CallsSection info={models.info} error={models.error} />
        </Section>
      </div>
    </aside>
  );
}

export function DemoBar({ side }: DemoBarProps) {
  const [open, setOpenState] = useState(() => readStorage(openKey(side)) === '1');
  const toggleRef = useRef<HTMLButtonElement>(null);

  const setOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setOpenState((prev) => {
        const value = typeof next === 'function' ? next(prev) : next;
        writeStorage(openKey(side), value ? '1' : '0');
        return value;
      });
    },
    [side],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isToggleShortcut(e, isTypingElement(e.target as HTMLElement | null))) {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setOpen]);

  const close = useCallback(() => {
    setOpen(false);
    toggleRef.current?.focus();
  }, [setOpen]);

  return (
    <div className="demo-bar" data-side={side}>
      <button
        ref={toggleRef}
        type="button"
        className="demo-bar-toggle"
        aria-label="演示控制"
        aria-expanded={open}
        aria-controls="demo-bar-panel"
        title="演示控制（快捷键 ` 或 Ctrl+Shift+D）"
        onClick={() => setOpen((o) => !o)}
      >
        <span aria-hidden="true">⚙</span>
        <span className="demo-bar-toggle-text">演示</span>
      </button>
      {open ? <Panel side={side} onClose={close} /> : null}
    </div>
  );
}
