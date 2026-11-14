// Feature: xiaoxing-elder-travel, Property 14: 预设求助卡要素完整
//
// Property 14：For any 常用求助预设和长辈方言，生成的求助卡都包含礼貌开场、求助内容，以及长辈只会讲哪种方言的说明。
//
// 判定用 helpCardHasElements：以“您好”开头、有“我们只会讲{方言名}”、去掉开场、方言说明和谢谢后的需求非空、有“谢谢”。
// 1. 常用求助：server/data 的全部真实求助预设 × 任意长辈方言 × 任意占位符取值（每个占位符随机为缺失、空白、
//    演示行程里的真实值或随机文字），presetHelpText 生成的求助卡满足四个要素，且不残留 { }
//    （没有数据的占位符用通用说法或去掉所在分句）。
// 2. 长辈说出需求时的模型输出：任意字符串、随机 JSON、求助卡形状的 JSON（可能包在 ```json 代码块里或带前后文字），
//    interpretHelpCardOutput 要么返回 undefined，要么返回满足四个要素的卡片；返回 undefined（或模型出错）时
//    服务改用 fallbackHelpCardText 把长辈的原话写进通用模板，这张卡也满足四个要素。
// **Validates: Requirements 16.2, 16.3**
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DIALECT_NAMES, dialectName } from '../../shared/trip-request';
import { TEMPLATE_PLACEHOLDERS, type TemplatePlaceholder } from '../dataset';
import { loadRealDataset } from '../orders/test-plan';
import {
  dialectStatementOf,
  fallbackHelpCardText,
  HELP_OPENING,
  HELP_THANKS,
  helpCardHasElements,
  helpNeedOf,
  helpSceneOf,
  helpVarsOf,
  interpretHelpCardOutput,
  presetHelpText,
  type HelpVars,
} from './help';
import { demoQaState } from './test-qa-fixture';

const NUM_RUNS = 100;
const ds = loadRealDataset();
const presets = ds.listHelpPresets();

/** 逐项检查四个要素（失败时能看出缺了哪一项），再用 helpCardHasElements 整体判定 */
function expectElements(text: string, name: string): void {
  expect(text.startsWith(HELP_OPENING), `没有以“您好”开头：${text}`).toBe(true);
  expect(text, '没有方言说明').toContain(dialectStatementOf(name));
  expect(helpNeedOf(text), `没有需求：${text}`).not.toBe('');
  expect(text, '没有谢谢').toContain(HELP_THANKS);
  expect(helpCardHasElements(text, name), text).toBe(true);
}

// ---------------------------------------------------------------------------
// 方言
// ---------------------------------------------------------------------------

/** 表单里直接填写的方言名：不在 DIALECT_NAMES 中，dialectName 按原文显示 */
const FREE_DIALECTS = ['潮汕话', '客家话', '闽南话', '四川话', '上海话', '温州话', '长沙话', 'Hakka'];

/**
 * 随机方言名：由下面的片段拼成 1～4 段。表单校验要求必填并去掉首尾空白，方言名又是一个词，
 * 所以不含空白、标点和花括号，也不含“您好”“谢谢”等卡片固定用语；
 * 片段里有 $ & ` ' 这类在 String.replace 替换串里有特殊含义的字符（方言名会被写进卡片）。
 */
const DIALECT_PIECES = ['粤', '潮汕', '客家', '闽', '话', '语', '方言', 'Hakka', 'min', '9', '-', '$', '&', '$&', '$$', "$'", '$`'];

/** 方言代码：表中的 yue、cmn，表单里直接填写的方言名，随机方言名 */
const dialectArb: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom(...Object.keys(DIALECT_NAMES)),
  fc.constantFrom(...FREE_DIALECTS),
  fc.array(fc.constantFrom(...DIALECT_PIECES), { minLength: 1, maxLength: 4 }).map((a) => a.join('')),
);

// ---------------------------------------------------------------------------
// 占位符的取值
// ---------------------------------------------------------------------------

/** 求助模板可用的占位符（方言名由方言单独给出） */
const VAR_KEYS = (Object.keys(TEMPLATE_PLACEHOLDERS) as TemplatePlaceholder[]).filter((k) => k !== 'dialectName');

/** 演示时刻：去程出发和到站、游玩日在酒店和景点、返程出发和到达 */
const DEMO_TIMES = [
  '2026-10-28T09:00:00+08:00',
  '2026-10-28T18:10:00+08:00',
  '2026-10-29T07:30:00+08:00',
  '2026-10-29T10:00:00+08:00',
  '2026-11-01T11:00:00+08:00',
  '2026-11-01T16:30:00+08:00',
];

/** 演示行程里的真实取值：各演示时刻、各预设用 helpVarsOf 得到的占位符值 */
const realValues = new Map<TemplatePlaceholder, string[]>();
for (const at of DEMO_TIMES) {
  const state = demoQaState(ds, at);
  const info = helpSceneOf(state, at);
  for (const preset of presets) {
    for (const [k, v] of Object.entries(helpVarsOf(state, at, info, preset)) as [TemplatePlaceholder, string | undefined][]) {
      if (v === undefined || k === 'dialectName') continue;
      const list = realValues.get(k) ?? [];
      if (!list.includes(v)) list.push(v);
      realValues.set(k, list);
    }
  }
}

/** 空白：和缺失一样视为没有数据 */
const BLANKS = ['', ' ', '\u3000', '\t'];

/**
 * 随机文字：数据里的名称、车次、时刻、地点等。不含花括号（值不是模板，留下的 { } 会和没填的占位符混淆）
 * 和句末标点 。！？（值是一个名称或时刻，不是句子）；可以有逗号、顿号、空格、括号和 $ & 等符号。
 */
const VALUE_PIECES = ['北京西站', '张师傅', '故宫', '北广场', 'B2 层', '出口', '酒店', 'G66', 'CZ3106', '10:00', 'T2', '6C', '（东门）', '，', '、', ' ', '-', '$&', '$1', 'abc'];
const randomValue: fc.Arbitrary<string> = fc
  .oneof(
    fc.array(fc.constantFrom(...VALUE_PIECES), { minLength: 1, maxLength: 4 }).map((a) => a.join('')),
    fc.string({ minLength: 1, maxLength: 10 }).map((s) => s.replace(/[{}。！？]/g, '')),
  )
  .filter((s) => s.trim() !== '');

/** 一个占位符的取值：缺失、空白、真实值或随机文字 */
function valueArb(key: TemplatePlaceholder): fc.Arbitrary<string | undefined> {
  const real = realValues.get(key) ?? [];
  return fc.oneof(
    { weight: 3, arbitrary: fc.constant<string | undefined>(undefined) },
    { weight: 1, arbitrary: fc.constantFrom(...BLANKS) },
    ...(real.length > 0 ? [{ weight: 2, arbitrary: fc.constantFrom(...real) }] : []),
    { weight: 2, arbitrary: randomValue },
  );
}

/** 任意占位符取值子集（缺失的占位符不出现在对象里） */
const varsArb: fc.Arbitrary<HelpVars> = fc.tuple(...VAR_KEYS.map(valueArb)).map((values) => {
  const vars: HelpVars = {};
  VAR_KEYS.forEach((k, i) => {
    const v = values[i];
    if (v !== undefined) vars[k] = v;
  });
  return vars;
});

// ---------------------------------------------------------------------------
// 模型输出
// ---------------------------------------------------------------------------

/** 求助卡片段：卡片固定用语、这位长辈和别的方言说明、需求、中英文标点、换行，以及会让 JSON 解析出错的花括号和引号 */
const cardPieces = (name: string): string[] => [
  HELP_OPENING,
  '您好！',
  dialectStatementOf(name),
  dialectStatementOf('粤语'),
  '我们只会讲',
  name,
  '听不太懂普通话',
  '请问接站专车在哪里上车？',
  '司机姓张',
  '我们想去故宫',
  '卫生间在哪里',
  '你想问专车喺边度上车',
  HELP_THANKS,
  '谢谢您了',
  '谢谢！',
  '，',
  '。',
  '！',
  '？',
  ',',
  '!',
  ' ',
  '\n',
  '{',
  '}',
  '"',
];

/** 任意文字：片段拼成的卡片样文字、任意 ASCII 字符串、任意 Unicode 字符串 */
const textArb = (name: string): fc.Arbitrary<string> =>
  fc.oneof(
    fc.array(fc.constantFrom(...cardPieces(name)), { maxLength: 10 }).map((a) => a.join('')),
    fc.string({ maxLength: 30 }),
    fc.string({ unit: 'grapheme', maxLength: 20 }),
  );

/** 求助卡形状的 JSON：三个字段可缺，偶尔类型不对 */
const cardJsonArb = (name: string): fc.Arbitrary<string> => {
  const field: fc.Arbitrary<unknown> = fc.oneof(
    { weight: 4, arbitrary: textArb(name) },
    { weight: 1, arbitrary: fc.oneof(fc.integer(), fc.constant(null), fc.array(fc.string(), { maxLength: 2 })) },
  );
  return fc
    .record({ cardMandarin: field, needMandarin: field, needDialect: field }, { requiredKeys: [] })
    .map((o) => JSON.stringify(o));
};

/** 任意模型输出：任意文字、随机 JSON、求助卡 JSON，以及包在代码块里或带前后文字的求助卡 JSON */
const outputArb = (name: string): fc.Arbitrary<string> =>
  fc.oneof(
    textArb(name),
    fc.json(),
    cardJsonArb(name),
    fc
      .tuple(fc.constantFrom('', '```json\n', '好的，求助卡如下：'), cardJsonArb(name), fc.constantFrom('', '\n```', '\n请把手机给工作人员看。'))
      .map(([a, b, c]) => a + b + c),
  );

// ---------------------------------------------------------------------------
// 属性
// ---------------------------------------------------------------------------

describe('Property 14：预设求助卡要素完整', () => {
  it('任意常用求助 × 任意方言 × 任意占位符取值：有礼貌开场、方言说明、需求和谢谢，不残留占位符', () => {
    fc.assert(
      fc.property(fc.constantFrom(...presets), dialectArb, varsArb, (preset, dialect, vars) => {
        const name = dialectName(dialect);
        const text = presetHelpText(preset, { ...vars, dialectName: name });
        expectElements(text, name);
        expect(text, `${preset.id} 残留占位符：${text}`).not.toMatch(/[{}]/);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('任意模型输出：interpretHelpCardOutput 返回 undefined 或有四个要素的卡片；兜底的通用模板也有四个要素', () => {
    const caseArb = dialectArb.chain((dialect) => {
      const name = dialectName(dialect);
      return fc.record({ name: fc.constant(name), output: outputArb(name), heard: textArb(name) });
    });
    fc.assert(
      fc.property(caseArb, ({ name, output, heard }) => {
        const out = interpretHelpCardOutput(output, name);
        if (out !== undefined) expectElements(out.text, name);
        // 模型没有结果或出错时用的通用模板
        expectElements(fallbackHelpCardText(name, heard), name);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
