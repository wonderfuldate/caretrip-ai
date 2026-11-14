// 出行信息填写页（需求 2）：出行长辈、行程、接站、您的信息与紧急联系人、补充说明。
// - 提交前用 shared/trip-request 的 validateTripRequest（与服务端同一套）校验，错误显示在对应字段旁；
//   第一次点“开始规划”之后，改一处就重新校验一次，改对了提示随即消失。
// - 表单每次修改都存草稿（localStorage），刷新不丢；状态里已有出行信息时以状态为准（见 form.ts 的 initialForm）。
// - 提交成功后服务端写入 request 并开始规划，子女端切到对话规划页（需求 2.9）。
// - “填入示例”用 demo/sample.ts 的 fillSample（POST /api/demo/sample 后发出 xiaoxing:sample 事件，与演示控制条相同），
//   由 App 统一填表。
import { useEffect, useMemo, useRef, useState } from 'react';
import { dateOf } from '../../../../shared/time';
import {
  BUDGET_RANGE,
  DEFAULT_HOME_TO_STATION_MIN,
  MAX_ELDERS,
  NOTE_MAX_LENGTH,
  TRIP_DAYS_RANGE,
  validateTripRequest,
  type TripRequestErrors,
} from '../../../../shared/trip-request';
import { api, ApiError, errorMessage, getStateSync, useDemoNow } from '../../common';
import { fillSample as requestSample } from '../../demo/sample';
import { destinationCities, originCities, useCatalog } from '../catalog';
import { ChoiceRow, SelectRow, TextRow, type FieldErrors } from '../components/fields';
import {
  addElder,
  clearDraft,
  DIALECT_OPTIONS,
  fieldId,
  formErrors,
  formToInput,
  initialForm,
  loadDraft,
  patchElder,
  patchForm,
  PICKUP_OPTIONS,
  removeElder,
  requestKey,
  saveDraft,
  type DialectChoice,
  type ElderForm,
  type PickupChoice,
  type StorageLike,
  type TripForm,
} from '../form';
import { PACKAGE_NAMES, type ChildPageProps, type PackageType } from '../view';

/** 选“让 AI 推荐”时目的地下拉框的取值 */
const AI_RECOMMEND = '__ai__';

const TAGLINES: Readonly<Record<PackageType, string>> = {
  gift: '子女给爸妈安排一趟旅行',
  visit: '爸妈来子女所在的城市',
};

const ELDER_TITLES = ['妈妈', '爸爸', '奶奶', '爷爷', '外婆', '外公'];
const CHILD_TITLES = ['女儿', '儿子', '儿媳', '女婿', '孙女', '孙子'];

function localStore(): StorageLike | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

/** 服务端 400 返回的字段错误 */
function serverFieldErrors(err: unknown): TripRequestErrors | undefined {
  if (!(err instanceof ApiError) || err.status !== 400) return undefined;
  const body = err.body as { errors?: unknown } | undefined;
  const errors = body?.errors;
  if (!errors || typeof errors !== 'object') return undefined;
  const out: TripRequestErrors = {};
  for (const [k, v] of Object.entries(errors as Record<string, unknown>)) if (typeof v === 'string') out[k] = v;
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface TripFormPageProps extends ChildPageProps {
  /** 填写的套餐（套餐页选的，或已提交的出行信息里的） */
  packageType: PackageType;
}

export function TripFormPage({ state, nav, packageType }: TripFormPageProps) {
  const { catalog, error: catalogError, reload } = useCatalog();
  const now = useDemoNow(30_000);
  const today = dateOf(now);
  const storage = useMemo(localStore, []);

  const [form, setForm] = useState<TripForm>(() => initialForm(loadDraft(storage), state.request, packageType));
  const [attempted, setAttempted] = useState(false);
  const [serverErrors, setServerErrors] = useState<Record<string, string> | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | undefined>(undefined);
  const [sampleLoading, setSampleLoading] = useState(false);
  const [sampleError, setSampleError] = useState<string | undefined>(undefined);
  const [focusTick, setFocusTick] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);

  // 草稿：记下编辑时状态里出行信息的指纹（提交成功后清掉草稿，之后状态变化不再写回）
  const basedOnRef = useRef(requestKey(state.request));
  basedOnRef.current = requestKey(state.request);
  const skipSaveRef = useRef(false);
  useEffect(() => {
    if (skipSaveRef.current) return;
    const basedOn = basedOnRef.current;
    saveDraft(storage, basedOn !== undefined ? { form, basedOn } : { form });
  }, [form, storage]);

  // 套餐页换了套餐（同一个填写页还开着时）
  useEffect(() => {
    setForm((f) => (f.packageType === packageType ? f : patchForm(f, { packageType })));
  }, [packageType]);

  const validation = useMemo(
    () => (catalog ? validateTripRequest(formToInput(form), { today, cities: catalog.cities }) : undefined),
    [form, catalog, today],
  );

  const errors: FieldErrors = useMemo(() => {
    if (serverErrors) return serverErrors;
    if (!attempted || !validation || validation.ok) return {};
    return formErrors(validation.errors, form);
  }, [attempted, validation, serverErrors, form]);
  const errorCount = Object.keys(errors).length;

  // 提交失败后把焦点移到第一个有问题的字段
  useEffect(() => {
    if (focusTick === 0) return;
    const el = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    if (el) {
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [focusTick]);

  const update = (patch: Partial<TripForm>) => {
    setServerErrors(undefined);
    setSubmitError(undefined);
    setForm((f) => patchForm(f, patch));
  };
  const updateElder = (i: number, patch: Partial<ElderForm>) => {
    setServerErrors(undefined);
    setSubmitError(undefined);
    setForm((f) => patchElder(f, i, patch));
  };

  const fillSample = async () => {
    setSampleLoading(true);
    setSampleError(undefined);
    try {
      // 取示例并发出 xiaoxing:sample 事件（与演示控制条相同），App 收到后填表
      setAttempted(false);
      await requestSample();
    } catch (err) {
      setSampleError(errorMessage(err));
    } finally {
      setSampleLoading(false);
    }
  };

  const submit = async () => {
    if (submitting) return;
    setAttempted(true);
    setSubmitError(undefined);
    setServerErrors(undefined);
    if (!catalog || !validation) {
      setSubmitError('可选城市还没有加载好，请稍后再试');
      return;
    }
    if (!validation.ok) {
      setFocusTick((n) => n + 1);
      return;
    }
    setSubmitting(true);
    try {
      await api.post('/api/trip-request', validation.value, { timeoutMs: 20_000 });
      skipSaveRef.current = true;
      clearDraft(storage);
      // 等新快照到了再切页面（WebSocket 通常已经先推过来了）
      await getStateSync().refresh();
      nav.go('plan');
    } catch (err) {
      const fieldErrs = serverFieldErrors(err);
      if (fieldErrs) {
        setServerErrors(formErrors(fieldErrs, form));
        setFocusTick((n) => n + 1);
      }
      setSubmitError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const isVisit = form.packageType === 'visit';
  const origins = catalog ? originCities(catalog) : [];
  const destinations = catalog ? destinationCities(catalog) : [];
  const destinationOptions = [
    ...(isVisit ? [] : [{ value: AI_RECOMMEND, label: '让 AI 推荐' }]),
    ...destinations.map((c) => ({ value: c.city, label: c.city })),
  ];
  const groupError = errors['elders'];

  return (
    <form
      ref={formRef}
      className="cx-trip-form"
      noValidate
      aria-label={`${PACKAGE_NAMES[form.packageType]}出行信息`}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="cx-form-top">
        <p>
          <strong>{PACKAGE_NAMES[form.packageType]}</strong>
          <span className="cx-muted">　{TAGLINES[form.packageType]}</span>
        </p>
        <div className="cx-form-top-actions">
          <button type="button" className="cx-link" onClick={() => void fillSample()} disabled={sampleLoading}>
            {sampleLoading ? '填入中…' : '填入示例'}
          </button>
        </div>
      </div>
      {sampleError ? (
        <p className="cx-error-text" role="alert" style={{ margin: '-6px 4px 10px' }}>
          示例信息读取失败：{sampleError}
        </p>
      ) : null}
      {state.request ? (
        <p className="cx-muted" role="note" style={{ margin: '-4px 4px 10px' }}>
          正在修改已提交的出行信息，重新提交后 AI 会按新的信息重新规划。
        </p>
      ) : null}

      <datalist id="tf-elder-titles">
        {ELDER_TITLES.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>
      <datalist id="tf-child-titles">
        {CHILD_TITLES.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>

      {/* 出行长辈 */}
      <section className="cx-card" aria-labelledby="tf-sec-elders">
        <h2 className="cx-card-title" id="tf-sec-elders">
          出行长辈
          <span className="cx-card-sub">1～{MAX_ELDERS} 位，主联系人接收行程卡</span>
        </h2>
        {groupError ? (
          <p className="cx-error-text cx-group-error" id={fieldId('elders')} role="alert">
            {groupError}
          </p>
        ) : null}
        {form.elders.map((e, i) => (
          <ElderFields
            key={e.id}
            elder={e}
            index={i}
            count={form.elders.length}
            errors={errors}
            onChange={(patch) => updateElder(i, patch)}
            onRemove={() => {
              setServerErrors(undefined);
              setForm((f) => removeElder(f, i));
            }}
          />
        ))}
        {form.elders.length < MAX_ELDERS ? (
          <button
            type="button"
            className="cx-add"
            onClick={() => {
              setServerErrors(undefined);
              setForm((f) => addElder(f));
            }}
          >
            + 添加一位同行长辈
          </button>
        ) : null}
      </section>

      {/* 行程 */}
      <section className="cx-card" aria-labelledby="tf-sec-trip">
        <h2 className="cx-card-title" id="tf-sec-trip">
          行程
        </h2>
        {catalogError ? (
          <p className="cx-error-text" role="alert">
            可选城市加载失败：{catalogError}{' '}
            <button type="button" className="cx-link" onClick={reload}>
              重试
            </button>
          </p>
        ) : !catalog ? (
          <p className="cx-muted" role="status">
            正在加载可选城市…
          </p>
        ) : null}
        <SelectRow
          path="origin"
          label="出发地"
          required
          errors={errors}
          value={form.origin}
          onChange={(v) => update({ origin: v })}
          options={origins.map((c) => ({ value: c.city, label: c.city }))}
          placeholder="请选择出发城市"
        />
        <SelectRow
          path="destination"
          label={isVisit ? '您所在城市' : '目的地'}
          required
          errors={errors}
          value={form.aiRecommend ? AI_RECOMMEND : form.destination}
          onChange={(v) => update(v === AI_RECOMMEND ? { aiRecommend: true } : { aiRecommend: false, destination: v })}
          options={destinationOptions}
          placeholder={isVisit ? '爸妈要去的城市' : '请选择目的地'}
          hint={
            form.aiRecommend
              ? 'AI 会结合爸妈的身体和喜好，从可选目的地中推荐几个让您挑'
              : isVisit
                ? '爸妈要来的城市，也就是您或亲属所在的城市'
                : undefined
          }
        />
        <TextRow
          path="departDate"
          label="去程日期"
          required
          errors={errors}
          type="date"
          value={form.departDate}
          min={today}
          onChange={(v) => update({ departDate: v })}
        />
        <TextRow
          path="returnDate"
          label="返程日期"
          errors={errors}
          type="date"
          value={form.returnDate}
          min={form.departDate || today}
          onChange={(v) => update({ returnDate: v })}
          hint="返程日期和游玩天数填一个即可，会自动换算"
        />
        <TextRow
          path="days"
          label="游玩天数"
          errors={errors}
          type="text"
          inputMode="numeric"
          maxLength={2}
          value={form.days}
          placeholder={`${TRIP_DAYS_RANGE.min}～${TRIP_DAYS_RANGE.max}，含往返当天`}
          suffix="天"
          onChange={(v) => update({ days: v.replace(/\D/g, '') })}
        />
        <TextRow
          path="homeToStationMin"
          label="家到车站"
          errors={errors}
          type="text"
          inputMode="numeric"
          maxLength={3}
          value={form.homeToStationMin}
          placeholder={`约多少分钟，不填按 ${DEFAULT_HOME_TO_STATION_MIN} 分钟`}
          suffix="分钟"
          onChange={(v) => update({ homeToStationMin: v.replace(/\D/g, '') })}
          hint="从家到出发的高铁站或机场大约要多久，用来算几点出门"
        />
        <TextRow
          path="budget"
          label="预算"
          errors={errors}
          type="text"
          inputMode="numeric"
          maxLength={6}
          value={form.budget}
          placeholder={`选填，${BUDGET_RANGE.min} 元起`}
          suffix="元"
          onChange={(v) => update({ budget: v.replace(/\D/g, '') })}
        />
      </section>

      {/* 接站 */}
      <section className="cx-card" aria-labelledby="tf-sec-pickup">
        <h2 className="cx-card-title" id="tf-sec-pickup">
          接站安排
        </h2>
        {isVisit ? (
          <p className="cx-muted" style={{ paddingTop: 2 }}>
            探亲出行由家人接站，到站时间、车厢和出站口会自动发给接站人。
          </p>
        ) : (
          <ChoiceRow<PickupChoice>
            path="pickup.type"
            label="接站方式"
            name="tf-pickup-type"
            value={form.pickupType}
            onChange={(v) => update({ pickupType: v })}
            options={PICKUP_OPTIONS}
            errors={errors}
            hint={PICKUP_OPTIONS.find((o) => o.value === form.pickupType)?.hint || undefined}
          />
        )}
        {isVisit || form.pickupType === 'family' ? (
          <>
            <TextRow
              path="pickup.name"
              label="接站人"
              required={isVisit}
              errors={errors}
              value={form.pickupName}
              placeholder="接站家人的姓名或称呼"
              maxLength={20}
              onChange={(v) => update({ pickupName: v })}
            />
            <TextRow
              path="pickup.phone"
              label="接站人电话"
              required={isVisit}
              errors={errors}
              type="tel"
              inputMode="numeric"
              maxLength={11}
              value={form.pickupPhone}
              placeholder="11 位手机号"
              onChange={(v) => update({ pickupPhone: v.replace(/\D/g, '') })}
            />
          </>
        ) : null}
      </section>

      {/* 您的信息与紧急联系人 */}
      <section className="cx-card" aria-labelledby="tf-sec-me">
        <h2 className="cx-card-title" id="tf-sec-me">
          您的信息
        </h2>
        <TextRow
          path="childTitle"
          label="爸妈叫您"
          required
          errors={errors}
          value={form.childTitle}
          list="tf-child-titles"
          maxLength={10}
          placeholder="如 女儿、儿子"
          onChange={(v) => update({ childTitle: v })}
          hint="长辈端会显示“打给女儿”按钮"
        />
        <ChoiceRow<'self' | 'other'>
          path="emergencyContact"
          label="紧急联系人"
          name="tf-emergency"
          value={form.emergencySelf ? 'self' : 'other'}
          onChange={(v) => update({ emergencySelf: v === 'self' })}
          options={[
            { value: 'self', label: '我本人' },
            { value: 'other', label: '其他家人' },
          ]}
          errors={errors}
        />
        {form.emergencySelf ? (
          <>
            <TextRow
              path="selfName"
              label="您的姓名"
              required
              errors={errors}
              value={form.selfName}
              maxLength={20}
              placeholder="作为紧急联系人"
              onChange={(v) => update({ selfName: v })}
            />
            <TextRow
              path="selfPhone"
              label="您的手机号"
              required
              errors={errors}
              type="tel"
              inputMode="numeric"
              maxLength={11}
              value={form.selfPhone}
              placeholder="11 位手机号"
              onChange={(v) => update({ selfPhone: v.replace(/\D/g, '') })}
            />
          </>
        ) : (
          <>
            <TextRow
              path="otherName"
              label="联系人姓名"
              required
              errors={errors}
              value={form.otherName}
              maxLength={20}
              placeholder="紧急联系人姓名"
              onChange={(v) => update({ otherName: v })}
            />
            <TextRow
              path="otherPhone"
              label="联系人电话"
              required
              errors={errors}
              type="tel"
              inputMode="numeric"
              maxLength={11}
              value={form.otherPhone}
              placeholder="11 位手机号"
              onChange={(v) => update({ otherPhone: v.replace(/\D/g, '') })}
            />
          </>
        )}
      </section>

      {/* 补充说明 */}
      <section className="cx-card" aria-labelledby="tf-sec-note">
        <h2 className="cx-card-title" id="tf-sec-note">
          <label htmlFor={fieldId('note')}>补充说明</label>
          <span className="cx-card-sub">选填</span>
        </h2>
        <textarea
          id={fieldId('note')}
          className="cx-textarea"
          rows={3}
          maxLength={NOTE_MAX_LENGTH}
          value={form.note}
          placeholder="如：结婚 40 周年，妈妈一直想去看天安门"
          aria-invalid={errors['note'] ? true : undefined}
          aria-describedby={errors['note'] ? `${fieldId('note')}-err` : undefined}
          onChange={(e) => update({ note: e.target.value })}
        />
        <p className="cx-counter" aria-hidden="true">
          {Array.from(form.note).length}/{NOTE_MAX_LENGTH}
        </p>
        {errors['note'] ? (
          <p className="cx-error-text" id={`${fieldId('note')}-err`}>
            {errors['note']}
          </p>
        ) : null}
      </section>

      <div className="cx-submitbar">
        {errorCount > 0 ? (
          <p className="cx-error-text" role="alert">
            还有 {errorCount} 处需要填写或修改
          </p>
        ) : submitError ? (
          <p className="cx-error-text" role="alert">
            {submitError}
          </p>
        ) : null}
        <button type="submit" className="cx-btn" disabled={submitting || !catalog} aria-busy={submitting || undefined}>
          {submitting ? '正在提交…' : '开始规划'}
        </button>
      </div>
    </form>
  );
}

interface ElderFieldsProps {
  elder: ElderForm;
  index: number;
  count: number;
  errors: FieldErrors;
  onChange: (patch: Partial<ElderForm>) => void;
  onRemove: () => void;
}

function ElderFields({ elder, index, count, errors, onChange, onRemove }: ElderFieldsProps) {
  const p = `elders.${index}`;
  const who = elder.title.trim() || `长辈 ${index + 1}`;
  return (
    <fieldset className="cx-elder">
      <legend className="sr-only">{`第 ${index + 1} 位出行长辈`}</legend>
      <div className="cx-elder-head">
        <span className="cx-elder-name" aria-hidden="true">
          {who}
        </span>
        <div className="cx-elder-tools">
          {count > 1 ? (
            <label className="cx-primary">
              <input
                type="radio"
                name="tf-primary-elder"
                checked={elder.isPrimary}
                onChange={() => onChange({ isPrimary: true })}
              />
              主联系人
            </label>
          ) : (
            <span className="cx-chip">主联系人</span>
          )}
          {count > 1 ? (
            <button type="button" className="cx-remove" onClick={onRemove}>
              删除<span className="sr-only">{who}</span>
            </button>
          ) : null}
        </div>
      </div>
      <TextRow
        path={`${p}.title`}
        label="称呼"
        required
        errors={errors}
        value={elder.title}
        list="tf-elder-titles"
        maxLength={10}
        placeholder="如 妈妈"
        onChange={(v) => onChange({ title: v })}
      />
      <TextRow
        path={`${p}.name`}
        label="姓名"
        required
        errors={errors}
        value={elder.name}
        maxLength={20}
        placeholder="与身份证一致"
        onChange={(v) => onChange({ name: v })}
      />
      <TextRow
        path={`${p}.age`}
        label="年龄"
        errors={errors}
        type="text"
        inputMode="numeric"
        maxLength={3}
        value={elder.age}
        placeholder="选填，用于老年人优惠"
        suffix="岁"
        onChange={(v) => onChange({ age: v.replace(/\D/g, '') })}
      />
      <TextRow
        path={`${p}.phone`}
        label="手机号"
        required
        errors={errors}
        type="tel"
        inputMode="numeric"
        maxLength={11}
        value={elder.phone}
        placeholder="11 位手机号"
        onChange={(v) => onChange({ phone: v.replace(/\D/g, '') })}
      />
      <SelectRow
        path={`${p}.dialect`}
        label="会讲的话"
        required
        errors={errors}
        value={elder.dialect}
        onChange={(v) => onChange({ dialect: v as DialectChoice })}
        options={DIALECT_OPTIONS}
        placeholder="请选择语言或方言"
        hint="行程卡和语音问答用这种话"
      />
      {elder.dialect === 'other' ? (
        <TextRow
          path={`${p}.dialectOther`}
          label="哪种方言"
          required
          errors={errors}
          value={elder.dialectOther}
          maxLength={10}
          placeholder="如 潮汕话、四川话"
          onChange={(v) => onChange({ dialectOther: v })}
        />
      ) : null}
      <TextRow
        path={`${p}.idNo`}
        label="证件号"
        errors={errors}
        value={elder.idNo}
        maxLength={18}
        placeholder="选填，身份证号"
        onChange={(v) => onChange({ idNo: v.toUpperCase() })}
      />
    </fieldset>
  );
}
