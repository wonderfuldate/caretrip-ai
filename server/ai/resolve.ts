// 模型解析：按“演示控制条的临时选择 → config/models.json → 内置默认值”的顺序确定每个功能用哪个模型（需求 21.2、21.5）。
// 纯函数，不读写任何状态，便于测试（Property 17）。
import {
  DEFAULT_FEATURES,
  type AsrFeatureConfig,
  type FeatureKey,
  type ImageFeatureConfig,
  type ModelsConfig,
  type TextFeatureConfig,
  type TtsFeatureConfig,
} from '../config';

/** 通过中转站调用文本模型的功能 */
export const TEXT_FEATURES = ['planner', 'dialect', 'elderQa', 'helpCard', 'vision'] as const;
export type TextFeatureKey = (typeof TEXT_FEATURES)[number];
export type ImageFeatureKey = 'image';
export type SpeechFeatureKey = 'asr' | 'tts';

export const ASR_PROVIDERS = ['sensevoice', 'browser', 'custom-http'] as const satisfies readonly AsrFeatureConfig['provider'][];
export const TTS_PROVIDERS = ['edge', 'browser', 'custom-http'] as const satisfies readonly TtsFeatureConfig['provider'][];

export type ReasoningEffort = NonNullable<TextFeatureConfig['reasoningEffort']>;
export type ModelSource = 'override' | 'config' | 'default';

/** 超时：规划 60 秒，其他功能 20 秒（design.md Error Handling）。图像生成通常要几十秒，默认放宽到 120 秒。 */
export const DEFAULT_TIMEOUT_MS = 20_000;
export const FEATURE_TIMEOUT_MS: Partial<Record<FeatureKey, number>> = { planner: 60_000, image: 120_000 };

interface ResolvedBase {
  feature: FeatureKey;
  /** 模型（或提供方）来自哪一层 */
  source: ModelSource;
  /** 是否在中转站的可用模型列表中；列表未知或该功能不走中转站时为 undefined */
  available: boolean | undefined;
}

export interface ResolvedTextModel extends ResolvedBase {
  feature: TextFeatureKey;
  kind: 'text';
  model: string;
  api: 'responses' | 'chat';
  reasoningEffort?: ReasoningEffort;
  stream: boolean;
  timeoutMs: number;
}

export interface ResolvedImageModel extends ResolvedBase {
  feature: ImageFeatureKey;
  kind: 'image';
  model: string;
  api: 'images';
  timeoutMs: number;
}

/** 语音识别和合成是提供方配置，不走中转站 */
export interface ResolvedSpeechProvider extends ResolvedBase {
  feature: SpeechFeatureKey;
  kind: SpeechFeatureKey;
  provider: string;
  /** 本地识别模型名（只在 asr 且提供方与配置一致时有值） */
  model?: string;
  available: undefined;
}

export type ResolvedModel = ResolvedTextModel | ResolvedImageModel | ResolvedSpeechProvider;

export interface ResolveInput {
  /** 演示控制条的临时选择，键为功能键；文本和图像功能的值是模型 id，asr、tts 的值是提供方 */
  overrides?: Readonly<Record<string, string>>;
  /** config/models.json 中的 features */
  config?: ModelsConfig['features'];
  /** 内置默认值，默认使用 DEFAULT_FEATURES */
  defaults?: typeof DEFAULT_FEATURES;
  /** 中转站的可用模型列表；还没获取到或获取失败时不传 */
  availableModels?: readonly string[];
}

export function isTextFeature(feature: string): feature is TextFeatureKey {
  return (TEXT_FEATURES as readonly string[]).includes(feature);
}

function pickOverride(overrides: ResolveInput['overrides'], feature: FeatureKey): string | undefined {
  const raw = overrides?.[feature];
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim();
  return v === '' ? undefined : v;
}

export function resolveModel(feature: TextFeatureKey, input?: ResolveInput): ResolvedTextModel;
export function resolveModel(feature: ImageFeatureKey, input?: ResolveInput): ResolvedImageModel;
export function resolveModel(feature: SpeechFeatureKey, input?: ResolveInput): ResolvedSpeechProvider;
export function resolveModel(feature: FeatureKey, input?: ResolveInput): ResolvedModel;
export function resolveModel(feature: FeatureKey, input: ResolveInput = {}): ResolvedModel {
  const defaults = input.defaults ?? DEFAULT_FEATURES;
  const override = pickOverride(input.overrides, feature);

  if (feature === 'asr' || feature === 'tts') {
    const cfg = input.config?.[feature];
    const base: AsrFeatureConfig | TtsFeatureConfig = cfg ?? defaults[feature];
    const allowed: readonly string[] = feature === 'asr' ? ASR_PROVIDERS : TTS_PROVIDERS;
    // 不认识的提供方直接忽略，退回配置文件
    const overrideProvider = override && allowed.includes(override) ? override : undefined;
    const provider = overrideProvider ?? base.provider;
    const model = feature === 'asr' && provider === base.provider ? (base as AsrFeatureConfig).model : undefined;
    return {
      feature,
      kind: feature,
      provider,
      ...(model ? { model } : {}),
      source: overrideProvider ? 'override' : cfg ? 'config' : 'default',
      available: undefined,
    };
  }

  // 配置文件按功能整体替换内置默认值；临时选择只替换模型，其余设置沿用配置文件或默认值
  const cfg: TextFeatureConfig | ImageFeatureConfig | undefined = input.config?.[feature];
  const base: TextFeatureConfig | ImageFeatureConfig = cfg ?? defaults[feature];
  const model = override ?? base.model;
  const source: ModelSource = override ? 'override' : cfg ? 'config' : 'default';
  const available = input.availableModels ? input.availableModels.includes(model) : undefined;
  const timeoutMs = base.timeoutMs ?? FEATURE_TIMEOUT_MS[feature] ?? DEFAULT_TIMEOUT_MS;

  if (feature === 'image') {
    return { feature, kind: 'image', model, api: 'images', timeoutMs, source, available };
  }
  const text = base as TextFeatureConfig;
  return {
    feature,
    kind: 'text',
    model,
    api: text.api ?? 'responses',
    ...(text.reasoningEffort ? { reasoningEffort: text.reasoningEffort } : {}),
    stream: text.stream ?? false,
    timeoutMs,
    source,
    available,
  };
}
