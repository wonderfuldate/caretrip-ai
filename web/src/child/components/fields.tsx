// 填写页的表单行：左边标签、右边控件，错误提示和说明显示在这一行下面（需求 2.7 就近说明问题）。
// 控件 id 由字段路径生成（fieldId），label 的 htmlFor、aria-invalid、aria-describedby 都在这里接好。
import type { InputHTMLAttributes, ReactNode } from 'react';
import { fieldId } from '../form';

export type FieldErrors = Readonly<Record<string, string>>;

export interface ControlProps {
  id: string;
  'aria-invalid': true | undefined;
  'aria-describedby': string | undefined;
  'aria-required': true | undefined;
}

export interface RowProps {
  /** 字段路径，如 elders.0.phone（与校验结果的键相同） */
  path: string;
  label: string;
  required?: boolean;
  errors: FieldErrors;
  hint?: ReactNode;
  /** 标签和控件上下对齐（多行文字） */
  stack?: boolean;
  children: (control: ControlProps) => ReactNode;
}

export function Row({ path, label, required, errors, hint, stack, children }: RowProps) {
  const id = fieldId(path);
  const error = errors[path];
  const describedBy = [error ? `${id}-err` : undefined, hint ? `${id}-hint` : undefined].filter(Boolean).join(' ');
  return (
    <div className={`cx-row${error ? ' is-invalid' : ''}${stack ? ' cx-row-stack' : ''}`}>
      <div className="cx-row-main">
        <label className="cx-row-label" htmlFor={id}>
          {label}
          {required ? (
            <span className="cx-req" aria-hidden="true">
              *
            </span>
          ) : null}
        </label>
        <div className="cx-row-control">
          {children({
            id,
            'aria-invalid': error ? true : undefined,
            'aria-describedby': describedBy || undefined,
            'aria-required': required ? true : undefined,
          })}
        </div>
      </div>
      {error ? (
        <p className="cx-field-error" id={`${id}-err`}>
          {error}
        </p>
      ) : null}
      {hint ? (
        <p className="cx-row-hint" id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export interface TextRowProps extends Omit<RowProps, 'children'> {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  type?: 'text' | 'tel' | 'date' | 'number';
  inputMode?: InputHTMLAttributes<HTMLInputElement>['inputMode'];
  maxLength?: number;
  min?: string;
  max?: string;
  list?: string;
  autoComplete?: string;
  suffix?: string;
}

export function TextRow({
  value,
  onChange,
  placeholder,
  type = 'text',
  inputMode,
  maxLength,
  min,
  max,
  list,
  autoComplete = 'off',
  suffix,
  ...row
}: TextRowProps) {
  return (
    <Row {...row}>
      {(control) => (
        <>
          <input
            {...control}
            className="cx-input"
            type={type}
            value={value}
            placeholder={placeholder}
            inputMode={inputMode}
            maxLength={maxLength}
            min={min}
            max={max}
            list={list}
            autoComplete={autoComplete}
            onChange={(e) => onChange(e.target.value)}
          />
          {suffix ? <span className="cx-suffix">{suffix}</span> : null}
        </>
      )}
    </Row>
  );
}

export interface SelectOption {
  value: string;
  label: string;
}

export interface SelectRowProps extends Omit<RowProps, 'children'> {
  value: string;
  onChange: (value: string) => void;
  options: readonly SelectOption[];
  /** 没选时显示的文字 */
  placeholder?: string;
}

export function SelectRow({ value, onChange, options, placeholder = '请选择', ...row }: SelectRowProps) {
  return (
    <Row {...row}>
      {(control) => (
        <select
          {...control}
          className={`cx-select${value === '' ? ' is-empty' : ''}`}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">{placeholder}</option>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      )}
    </Row>
  );
}

export interface ChoiceRowProps<T extends string> {
  path: string;
  label: string;
  /** radio 的 name，同一页面内唯一 */
  name: string;
  value: T;
  onChange: (value: T) => void;
  options: readonly { value: T; label: string }[];
  errors: FieldErrors;
  hint?: ReactNode;
}

/** 单选按钮组：一行标签，下面是几个胶囊按钮（原生 radio，键盘可用） */
export function ChoiceRow<T extends string>({ path, label, name, value, onChange, options, errors, hint }: ChoiceRowProps<T>) {
  const id = fieldId(path);
  const error = errors[path];
  return (
    <div className={`cx-row${error ? ' is-invalid' : ''}`}>
      <div className="cx-row-main">
        <span className="cx-row-label" id={`${id}-label`}>
          {label}
        </span>
        <div
          className="cx-seg"
          role="radiogroup"
          aria-labelledby={`${id}-label`}
          aria-describedby={[error ? `${id}-err` : '', hint ? `${id}-hint` : ''].filter(Boolean).join(' ') || undefined}
        >
          {options.map((o) => (
            <label key={o.value} className={`cx-seg-item${o.value === value ? ' is-on' : ''}`}>
              <input
                type="radio"
                name={name}
                value={o.value}
                checked={o.value === value}
                aria-invalid={error ? true : undefined}
                onChange={() => onChange(o.value)}
              />
              {o.label}
            </label>
          ))}
        </div>
      </div>
      {error ? (
        <p className="cx-field-error" id={`${id}-err`}>
          {error}
        </p>
      ) : null}
      {hint ? (
        <p className="cx-row-hint" id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}
