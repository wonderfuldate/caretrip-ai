// Feature: xiaoxing-elder-travel, Property 17: 模型解析顺序
// For any 内置默认值、配置文件和演示控制条临时选择的组合，每个功能使用的模型都按临时选择、配置文件、
// 内置默认值的顺序确定；不在可用模型列表中的模型都会被标记。
// **Validates: Requirements 21.2, 21.4, 21.5**
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DEFAULT_FEATURES, FEATURE_KEYS, type ModelsConfig } from '../config';
import {
  ASR_PROVIDERS,
  TEXT_FEATURES,
  TTS_PROVIDERS,
  resolveModel,
  type ImageFeatureKey,
  type ResolveInput,
  type TextFeatureKey,
} from './resolve';

const RUNS = { numRuns: 100 };

type ModelFeatureKey = TextFeatureKey | ImageFeatureKey;

// ---------------------------------------------------------------------------
// 生成器
// ---------------------------------------------------------------------------

/** 会被 String.prototype.trim 去掉的空白（含全角空格） */
const whitespaceArb = fc.array(fc.constantFrom(' ', '\t', '\n', '\r', '\u3000'), { maxLength: 3 }).map((a) => a.join(''));
/** 空白的临时选择（包括空字符串） */
const blankArb = fc.array(fc.constantFrom(' ', '\t', '\n', '\r', '\u3000'), { maxLength: 4 }).map((a) => a.join(''));

/** 模型 id：常见模型名和随机名混合，常见名让“在列表中”的情况更常出现 */
const modelIdArb = fc.oneof(
  fc.constantFrom('gpt-6.1-sol', 'gpt-4o', 'gpt-image-2', 'qwen-max', 'deepseek-v3'),
  fc.string({ unit: fc.constantFrom(...'abcdxyz0123456789-._:/'.split('')), minLength: 1, maxLength: 16 }),
);

/** 提供方名：两类合法提供方和几个不合法的写法（大小写不同、不存在的提供方） */
const providerNameArb = fc.constantFrom(...ASR_PROVIDERS, ...TTS_PROVIDERS, 'SenseVoice', 'Edge', 'whisper');

const padded = (core: fc.Arbitrary<string>) => fc.tuple(whitespaceArb, core, whitespaceArb).map(([a, b, c]) => a + b + c);

/** 演示控制条的一个临时选择：带前后空白的模型 id 或提供方名，或者空白 */
const overrideValueArb = fc.oneof(padded(modelIdArb), padded(providerNameArb), blankArb);

const textCfgArb = fc.record(
  {
    model: modelIdArb,
    api: fc.constantFrom('responses', 'chat'),
    reasoningEffort: fc.constantFrom('minimal', 'low', 'medium', 'high'),
    stream: fc.boolean(),
    timeoutMs: fc.integer({ min: 1, max: 600_000 }),
  },
  { requiredKeys: ['model', 'api'] },
);
const imageCfgArb = fc.record(
  { model: modelIdArb, api: fc.constant('images'), timeoutMs: fc.integer({ min: 1, max: 600_000 }) },
  { requiredKeys: ['model', 'api'] },
);
const asrCfgArb = fc.record({ provider: fc.constantFrom(...ASR_PROVIDERS), model: modelIdArb }, { requiredKeys: ['provider'] });
const ttsCfgArb = fc.record({ provider: fc.constantFrom(...TTS_PROVIDERS) });

const featureModels = {
  planner: textCfgArb,
  dialect: textCfgArb,
  elderQa: textCfgArb,
  helpCard: textCfgArb,
  vision: textCfgArb,
  asr: asrCfgArb,
  tts: ttsCfgArb,
  image: imageCfgArb,
};

/** 内置默认值：每个功能都有 */
const defaultsArb: fc.Arbitrary<typeof DEFAULT_FEATURES> = fc.record(featureModels);
/** 配置文件：任意功能可以不写 */
const configArb: fc.Arbitrary<ModelsConfig['features']> = fc.record(featureModels, { requiredKeys: [] });
/** 临时选择：任意功能可以没有 */
const overridesArb = fc
  .record(
    Object.fromEntries(FEATURE_KEYS.map((k) => [k, overrideValueArb])) as Record<(typeof FEATURE_KEYS)[number], fc.Arbitrary<string>>,
    { requiredKeys: [] },
  )
  .map((o) => Object.fromEntries(Object.entries(o).filter((e): e is [string, string] => typeof e[1] === 'string')));

/** 三层输入，每一层都可能缺省（defaults 缺省时使用 DEFAULT_FEATURES） */
const layersArb: fc.Arbitrary<ResolveInput> = fc.record(
  { overrides: overridesArb, config: configArb, defaults: defaultsArb },
  { requiredKeys: [] },
);

const modelFeatureArb = fc.constantFrom<ModelFeatureKey>(...TEXT_FEATURES, 'image');
const availableListArb = fc.option(fc.array(modelIdArb, { maxLength: 6 }), { nil: undefined });

// ---------------------------------------------------------------------------
// 期望值：按“临时选择 → 配置文件 → 内置默认值”推出
// ---------------------------------------------------------------------------

function expectedFor(feature: ModelFeatureKey, input: ResolveInput) {
  const cfg = input.config?.[feature];
  const base = cfg ?? (input.defaults ?? DEFAULT_FEATURES)[feature];
  const override = input.overrides?.[feature]?.trim() ?? '';
  if (override !== '') return { model: override, source: 'override' as const, base };
  return { model: base.model, source: cfg ? ('config' as const) : ('default' as const), base };
}

function withoutKey(overrides: ResolveInput['overrides'], key: string): Record<string, string> {
  return Object.fromEntries(Object.entries(overrides ?? {}).filter(([k]) => k !== key));
}

describe('Property 17: 模型解析顺序', () => {
  it('文本和图像功能的模型按临时选择 → 配置文件 → 内置默认值确定，source 标明来源', () => {
    fc.assert(
      fc.property(modelFeatureArb, layersArb, (feature, input) => {
        const exp = expectedFor(feature, input);
        const r = resolveModel(feature, input);
        if (r.kind !== 'text' && r.kind !== 'image') throw new Error(`意外的结果类型：${r.kind}`);
        expect(r.feature).toBe(feature);
        expect(r.model).toBe(exp.model);
        expect(r.source).toBe(exp.source);
        // 临时选择只替换模型，调用方式和超时沿用配置文件（整体替换默认值）或默认值
        expect(r.api).toBe(exp.base.api);
        if (exp.base.timeoutMs !== undefined) expect(r.timeoutMs).toBe(exp.base.timeoutMs);
      }),
      RUNS,
    );
  });

  it('模型在可用模型列表中标记为 true，不在列表中为 false，列表未知时为 undefined', () => {
    fc.assert(
      fc.property(
        modelFeatureArb,
        layersArb,
        fc.array(modelIdArb, { maxLength: 6 }),
        fc.constantFrom('unknown', 'listed', 'missing'),
        fc.nat(),
        (feature, input, others, mode, pos) => {
          const { model } = expectedFor(feature, input);
          const rest = others.filter((m) => m !== model);
          const i = pos % (rest.length + 1);
          const availableModels =
            mode === 'unknown' ? undefined : mode === 'listed' ? [...rest.slice(0, i), model, ...rest.slice(i)] : rest;
          const r = resolveModel(feature, { ...input, availableModels });
          expect(r.model).toBe(model);
          expect(r.available).toBe(mode === 'unknown' ? undefined : mode === 'listed');
        },
      ),
      RUNS,
    );
  });

  it('空白的临时选择视为没有临时选择', () => {
    fc.assert(
      fc.property(fc.constantFrom(...FEATURE_KEYS), layersArb, blankArb, availableListArb, (feature, input, blank, availableModels) => {
        const rest = withoutKey(input.overrides, feature);
        const without = resolveModel(feature, { ...input, overrides: rest, availableModels });
        const withBlank = resolveModel(feature, { ...input, overrides: { ...rest, [feature]: blank }, availableModels });
        expect(withBlank).toEqual(without);
        expect(withBlank.source).not.toBe('override');
      }),
      RUNS,
    );
  });

  it('asr、tts 的临时选择只接受合法的提供方，不合法的忽略并退回配置文件或默认值', () => {
    // 让该功能的临时选择更常出现合法提供方：没有、带空白的提供方名、任意临时选择值
    const speechOverrideArb = fc.oneof(fc.constant(undefined), padded(providerNameArb), overrideValueArb);
    fc.assert(
      fc.property(
        fc.constantFrom('asr', 'tts'),
        layersArb,
        speechOverrideArb,
        availableListArb,
        (feature, layers, choice, availableModels) => {
          const rest = withoutKey(layers.overrides, feature);
          const overrides = choice === undefined ? rest : { ...rest, [feature]: choice };
          const allowed: readonly string[] = feature === 'asr' ? ASR_PROVIDERS : TTS_PROVIDERS;
          const cfg = layers.config?.[feature];
          const base = cfg ?? (layers.defaults ?? DEFAULT_FEATURES)[feature];
          const picked = choice?.trim() ?? '';
          const valid = allowed.includes(picked);

          const r = resolveModel(feature, { ...layers, overrides, availableModels });
          expect(r.kind).toBe(feature);
          expect(r.provider).toBe(valid ? picked : base.provider);
          expect(r.source).toBe(valid ? 'override' : cfg ? 'config' : 'default');
          // 语音不走中转站，不按可用模型列表标记
          expect(r.available).toBeUndefined();
          // 本地识别模型名只在提供方与配置一致时保留
          if (feature === 'asr') {
            const baseModel = 'model' in base ? base.model : undefined;
            expect(r.model).toBe(r.provider === base.provider ? baseModel : undefined);
          }
        },
      ),
      RUNS,
    );
  });
});
