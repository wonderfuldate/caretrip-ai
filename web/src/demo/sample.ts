// 演示“填入示例信息”的前端事件总线（需求 20.5）。
// POST /api/demo/sample 只返回演示故事里的示例数据，不修改服务端状态；
// 控制条拿到数据后通过 window 上的 CustomEvent('xiaoxing:sample') 发出，子女端填写页订阅后填进表单。
//
// 用法（子女端填写页）：
//   useEffect(() => onSampleFilled((sample) => setForm(fromRequest(sample.request))), []);
import type { CareDimension, TripRequest } from '../../../shared/types';
import { api } from '../common/api';

export const SAMPLE_EVENT = 'xiaoxing:sample';

/** POST /api/demo/sample 返回的示例信息（去掉 ok），来自 server/data/demo-story.json */
export interface SampleData {
  /** 故事标题，如 结婚 40 周年·爸妈的北京之旅 */
  title: string;
  /** 填入出行信息表单的内容：长辈、出发城市、目的地、日期、预算、接站等 */
  request: TripRequest;
  /** 演示中子女会说的话（按顺序） */
  childLines: string[];
  /** 回答关怀追问用的示例 */
  careAnswers: { elderId?: string; dimension: CareDimension; text: string }[];
  /** 子女语音留言的文字内容 */
  voiceMessageText?: string;
  /** 演示时钟的起点（下单时） */
  demoStartAt: string;
}

let lastSample: SampleData | undefined;

function eventTarget(): EventTarget | undefined {
  return typeof window === 'undefined' ? undefined : window;
}

/** 最近一次填入的示例信息（页面晚于点击才挂载时可以用它补上） */
export function getLastSample(): SampleData | undefined {
  return lastSample;
}

/** 发出“填入示例信息”事件 */
export function emitSampleFilled(sample: SampleData): void {
  lastSample = sample;
  eventTarget()?.dispatchEvent(new CustomEvent<SampleData>(SAMPLE_EVENT, { detail: sample }));
}

/** 订阅“填入示例信息”事件，返回取消订阅的函数 */
export function onSampleFilled(cb: (sample: SampleData) => void): () => void {
  const target = eventTarget();
  if (!target) return () => {};
  const handler = (e: Event) => cb((e as CustomEvent<SampleData>).detail);
  target.addEventListener(SAMPLE_EVENT, handler);
  return () => target.removeEventListener(SAMPLE_EVENT, handler);
}

/** 向服务端取示例信息 */
export async function fetchSample(): Promise<SampleData> {
  const { ok: _ok, ...data } = await api.post<SampleData & { ok: true }>('/api/demo/sample');
  return data;
}

/** 取示例信息并发出事件（演示控制条的“填入示例信息”按钮） */
export async function fillSample(): Promise<SampleData> {
  const sample = await fetchSample();
  emitSampleFilled(sample);
  return sample;
}
