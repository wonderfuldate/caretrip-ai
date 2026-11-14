// Feature: xiaoxing-elder-travel, Property 2: 出行信息校验
//
// For any 出行信息表单，校验通过当且仅当：所有必填项非空，所有手机号都是 11 位数字，去程日期不早于演示时钟当天，
// 返程日期（如有）不早于去程日期，并且探亲出行填写了接站人姓名和电话。
// 用 server/data 下的真实城市数据，验证：
// 1. 随机生成保证合法的表单（随机称呼、姓名、11 位手机号、1～2 位长辈且主联系人唯一、孝心旅行或探亲出行、
//    有车站或机场的出发地和预置目的地、去程日期不早于今天、返程不早于去程等），校验一定通过；
//    返回的 value 中手机号都是 11 位数字，去程日期不早于今天，返程日期不早于去程日期，必填项非空，
//    探亲出行带有接站人姓名和电话；
// 2. 在合法表单上随机施加一种破坏（清空某个必填项、手机号改成非 11 位、去程早于今天、返程早于去程、
//    探亲出行去掉接站人姓名或电话），校验一定不通过，且 errors 中包含对应的字段路径。
// **Validates: Requirements 2.3, 2.5, 2.7**
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { loadDatasetFromDir } from '../server/dataset/index';
import { addDays, diffDays, isValidDate } from './time';
import { ELDER_AGE_RANGE, validateTripRequest, type TripCityOption } from './trip-request';

const NUM_RUNS = 200;
const DATA_DIR = fileURLToPath(new URL('../server/data', import.meta.url));

// 真实数据只载入一次
const cities: TripCityOption[] = loadDatasetFromDir(DATA_DIR).listCities();
/** 可作出发地的城市：有高铁站或机场 */
const originCities = cities.filter((c) => c.railStations.length + c.airports.length > 0).map((c) => c.city);
/** 可作目的地的城市：预置目的地 */
const destinationCities = cities.filter((c) => c.isDestination).map((c) => c.city);
/** 出发地和目的地不同的组合 */
const cityPairs = originCities.flatMap((o) => destinationCities.filter((d) => d !== o).map((d) => [o, d] as const));

const PHONE_RE = /^\d{11}$/;
const BASE_DAY = '2026-10-26';

// ---------------------------------------------------------------------------
// 合法表单的生成器
// ---------------------------------------------------------------------------

/** 首尾可能带的空白（校验会去掉），含全角空格 */
const pad = fc.constantFrom('', '', '', ' ', '  ', '\t', '\u3000');
const padded = (arb: fc.Arbitrary<string>) => fc.tuple(pad, arb, pad).map(([a, s, b]) => a + s + b);

/** 去掉首尾空白后非空的文字 */
const filledText = padded(
  fc
    .oneof(
      fc.constantFrom('妈妈', '爸爸', '外婆', '女儿', '儿子', '陈秀英', '林国强', '林晓', 'yue', 'cmn', '潮汕话'),
      fc.string({ minLength: 1, maxLength: 12 }),
    )
    .filter((s) => s.trim() !== ''),
);

const digits = (n: number) => fc.array(fc.integer({ min: 0, max: 9 }), { minLength: n, maxLength: n }).map((a) => a.join(''));

/** 11 位数字手机号（首尾可能带空白） */
const validPhone = padded(digits(11));

/** 非空、但去掉首尾空白后不是 11 位数字的手机号 */
const badPhone = fc
  .oneof(
    // 位数不对的纯数字
    fc
      .integer({ min: 1, max: 20 })
      .filter((n) => n !== 11)
      .chain(digits),
    // 11 位里混入非数字（含全角数字）
    fc
      .tuple(digits(10), fc.constantFrom('a', '-', '+', ' ', '一', '０', '.'), fc.integer({ min: 0, max: 10 }))
      .map(([d, ch, i]) => d.slice(0, i) + ch + d.slice(i)),
    fc.string({ minLength: 1, maxLength: 15 }),
  )
  .filter((s) => s.trim() !== '' && !PHONE_RE.test(s.trim()));

/** 一位长辈除编号和主联系人以外的字段 */
const elderFields = fc.record({
  title: filledText,
  name: filledText,
  phone: validPhone,
  dialect: filledText,
  age: fc.option(
    fc.oneof(fc.integer(ELDER_AGE_RANGE), fc.integer(ELDER_AGE_RANGE).map(String)),
    { nil: undefined },
  ),
  idNo: fc.option(fc.string({ maxLength: 18 }), { nil: undefined }),
});

const elderId = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,11}$/);

/** 1～2 位长辈，编号不重复（不填编号时按 elder-1、elder-2 生成），主联系人唯一 */
const eldersArb = fc.integer({ min: 1, max: 2 }).chain((n) =>
  fc
    .tuple(
      fc.array(elderFields, { minLength: n, maxLength: n }),
      fc.array(fc.option(elderId, { nil: undefined }), { minLength: n, maxLength: n }),
      fc.integer({ min: 0, max: n - 1 }),
      // 非主联系人的 isPrimary 写法；只有 1 位长辈时也可以不指定主联系人（会自动设为主联系人）
      fc.constantFrom(false, undefined),
      fc.boolean(),
    )
    .filter(([, ids]) => {
      const resolved = ids.map((id, i) => id ?? `elder-${i + 1}`);
      return new Set(resolved).size === resolved.length;
    })
    .map(([fields, ids, primary, otherFlag, singleOmitPrimary]) =>
      fields.map((e, i) => ({
        ...(ids[i] !== undefined ? { id: ids[i] } : {}),
        ...e,
        isPrimary: i === primary && !(n === 1 && singleOmitPrimary) ? true : otherFlag,
      })),
    ),
);

/** 出发地、目的地（可能带“市”） */
const placesArb = fc
  .tuple(fc.constantFrom(...cityPairs), fc.boolean(), fc.boolean())
  .map(([[o, d], oSuffix, dSuffix]) => ({ origin: oSuffix ? `${o}市` : o, destination: dSuffix ? `${d}市` : d }));

/** 去程日期不早于今天；返程日期和游玩天数至少一个，同时填写时一致 */
const datesArb = (today: string) =>
  fc.integer({ min: 0, max: 400 }).chain((offset) => {
    const departDate = addDays(today, offset);
    const daysValue = (n: number) => fc.constantFrom<number | string>(n, String(n));
    return fc.oneof(
      fc.integer({ min: 0, max: 60 }).map((k) => ({ departDate, returnDate: addDays(departDate, k) })),
      fc.integer({ min: 1, max: 15 }).chain((n) => daysValue(n).map((days) => ({ departDate, days }))),
      fc
        .integer({ min: 0, max: 14 })
        .chain((k) => daysValue(k + 1).map((days) => ({ departDate, returnDate: addDays(departDate, k), days }))),
    );
  });

/** 选填项：在范围内或不填 */
const optionalsArb = fc.record({
  homeToStationMin: fc.option(fc.integer({ min: 5, max: 300 }), { nil: undefined }),
  budget: fc.option(
    fc.oneof(fc.integer({ min: 500, max: 200_000 }), fc.double({ min: 500, max: 200_000, noNaN: true })),
    { nil: undefined },
  ),
  note: fc.option(fc.oneof(fc.string({ maxLength: 200 }), fc.constantFrom('结婚 40 周年', '好'.repeat(200))), {
    nil: undefined,
  }),
});

const contactArb = fc.record({ name: filledText, phone: validPhone });

type Form = Record<string, any>;
interface Meta {
  today: string;
  packageType: 'gift' | 'visit';
  /** 实际生效的“让 AI 推荐”（只有孝心旅行才生效） */
  aiRecommend: boolean;
  departDate: string;
  elderCount: number;
  /** 实际生效的接站方式 */
  pickupType: 'family' | 'car' | 'none';
}
interface ValidCase {
  form: Form;
  meta: Meta;
}

const giftArb = (today: string): fc.Arbitrary<ValidCase> =>
  fc
    .record({
      childTitle: filledText,
      packageType: padded(fc.constant('gift')),
      elders: eldersArb,
      places: placesArb,
      aiRecommend: fc.option(fc.boolean(), { nil: undefined }),
      omitDestination: fc.boolean(),
      dates: datesArb(today),
      optionals: optionalsArb,
      pickup: fc.option(
        fc.record({
          type: fc.constantFrom('family', 'car', 'none', undefined),
          name: fc.option(filledText, { nil: undefined }),
          phone: fc.option(validPhone, { nil: undefined }),
        }),
        { nil: undefined },
      ),
      emergencyContact: contactArb,
    })
    .map(({ places, omitDestination, dates, optionals, ...rest }) => {
      const aiRecommend = rest.aiRecommend === true;
      const form: Form = {
        ...rest,
        origin: places.origin,
        // 让 AI 推荐时可以不填目的地
        ...(aiRecommend && omitDestination ? {} : { destination: places.destination }),
        ...dates,
        ...optionals,
      };
      return {
        form,
        meta: {
          today,
          packageType: 'gift',
          aiRecommend,
          departDate: dates.departDate,
          elderCount: rest.elders.length,
          pickupType: rest.pickup?.type ?? 'car',
        },
      };
    });

const visitArb = (today: string): fc.Arbitrary<ValidCase> =>
  fc
    .record({
      childTitle: filledText,
      packageType: padded(fc.constant('visit')),
      elders: eldersArb,
      places: placesArb,
      // 探亲出行的“让 AI 推荐”不生效，目的地必填
      aiRecommend: fc.option(fc.boolean(), { nil: undefined }),
      dates: datesArb(today),
      optionals: optionalsArb,
      pickup: fc.record({ type: fc.constantFrom('family', undefined), name: filledText, phone: validPhone }),
      emergencyContact: contactArb,
    })
    .map(({ places, dates, optionals, ...rest }) => ({
      form: { ...rest, ...places, ...dates, ...optionals },
      meta: {
        today,
        packageType: 'visit',
        aiRecommend: false,
        departDate: dates.departDate,
        elderCount: rest.elders.length,
        pickupType: 'family',
      },
    }));

/** 演示时钟当天（2026-10-26 前后约 5 年）和一份合法表单 */
const validCaseArb: fc.Arbitrary<ValidCase> = fc
  .integer({ min: -2000, max: 2000 })
  .map((n) => addDays(BASE_DAY, n))
  .chain((today) => fc.oneof(giftArb(today), visitArb(today)));

// ---------------------------------------------------------------------------
// 破坏
// ---------------------------------------------------------------------------

/** 清空的写法：删掉字段、undefined、null、空字符串、只有空白 */
type ClearHow = 'delete' | 'undefined' | 'null' | 'empty' | 'blank';
const clearHow = fc.constantFrom<ClearHow>('delete', 'undefined', 'null', 'empty', 'blank');

type Breakage =
  | { kind: 'clearRequired'; path: string; how: ClearHow }
  | { kind: 'clearElders'; how: 'delete' | 'emptyArray' | 'null' }
  | { kind: 'clearReturnAndDays'; how: ClearHow }
  | { kind: 'badPhone'; path: string; value: string }
  | { kind: 'departBeforeToday'; daysBefore: number }
  | { kind: 'returnBeforeDepart'; daysBefore: number }
  | { kind: 'visitDropPickup'; drop: 'name' | 'phone' | 'both' | 'object' };

/** 按字段路径写入或删除（中间对象不存在时补上） */
function setPath(obj: Form, path: string, value: unknown, remove = false): void {
  const keys = path.split('.');
  let cur: any = obj;
  for (const k of keys.slice(0, -1)) {
    if (cur[k] === null || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  }
  const last = keys[keys.length - 1]!;
  if (remove) delete cur[last];
  else cur[last] = value;
}

function clearPath(obj: Form, path: string, how: ClearHow): void {
  if (how === 'delete') setPath(obj, path, undefined, true);
  else setPath(obj, path, { undefined, null: null, empty: '', blank: ' \t\u3000 ' }[how]);
}

/** 施加破坏，返回 errors 中应当出现的字段路径 */
function applyBreakage(form: Form, b: Breakage, meta: Meta): string[] {
  switch (b.kind) {
    case 'clearRequired':
      clearPath(form, b.path, b.how);
      return [b.path];
    case 'clearElders':
      if (b.how === 'delete') delete form.elders;
      else form.elders = b.how === 'null' ? null : [];
      return ['elders'];
    case 'clearReturnAndDays':
      clearPath(form, 'returnDate', b.how);
      clearPath(form, 'days', b.how);
      return ['returnDate', 'days'];
    case 'badPhone':
      setPath(form, b.path, b.value);
      return [b.path];
    case 'departBeforeToday':
      form.departDate = addDays(meta.today, -b.daysBefore);
      return ['departDate'];
    case 'returnBeforeDepart':
      form.returnDate = addDays(meta.departDate, -b.daysBefore);
      return ['returnDate'];
    case 'visitDropPickup':
      if (b.drop === 'object') {
        delete form.pickup;
        return ['pickup.name', 'pickup.phone'];
      }
      if (b.drop !== 'phone') delete form.pickup.name;
      if (b.drop !== 'name') delete form.pickup.phone;
      return b.drop === 'both' ? ['pickup.name', 'pickup.phone'] : [`pickup.${b.drop}`];
  }
}

/** 根据合法表单的情况，列出可以施加的破坏 */
function breakageArb(meta: Meta): fc.Arbitrary<Breakage> {
  const elderIdx = Array.from({ length: meta.elderCount }, (_, i) => i);
  const required = [
    'childTitle',
    'packageType',
    'origin',
    'departDate',
    'emergencyContact.name',
    'emergencyContact.phone',
    ...elderIdx.flatMap((i) => ['title', 'name', 'phone', 'dialect'].map((k) => `elders.${i}.${k}`)),
    ...(meta.aiRecommend ? [] : ['destination']),
    ...(meta.packageType === 'visit' ? ['pickup.name', 'pickup.phone'] : []),
  ];
  const phonePaths = [
    ...elderIdx.map((i) => `elders.${i}.phone`),
    'emergencyContact.phone',
    // 接站人手机号：探亲出行必填；孝心旅行只要接站方式不是“不接站”，填了就要是 11 位
    ...(meta.pickupType !== 'none' ? ['pickup.phone'] : []),
  ];
  const options: fc.Arbitrary<Breakage>[] = [
    fc.record({ kind: fc.constant('clearRequired' as const), path: fc.constantFrom(...required), how: clearHow }),
    fc.record({ kind: fc.constant('clearElders' as const), how: fc.constantFrom('delete' as const, 'emptyArray' as const, 'null' as const) }),
    fc.record({ kind: fc.constant('clearReturnAndDays' as const), how: clearHow }),
    fc.record({ kind: fc.constant('badPhone' as const), path: fc.constantFrom(...phonePaths), value: badPhone }),
    fc.record({ kind: fc.constant('departBeforeToday' as const), daysBefore: fc.integer({ min: 1, max: 400 }) }),
    fc.record({ kind: fc.constant('returnBeforeDepart' as const), daysBefore: fc.integer({ min: 1, max: 60 }) }),
  ];
  if (meta.packageType === 'visit') {
    options.push(
      fc.record({
        kind: fc.constant('visitDropPickup' as const),
        drop: fc.constantFrom('name' as const, 'phone' as const, 'both' as const, 'object' as const),
      }),
    );
  }
  return fc.oneof(...options);
}

const brokenCaseArb = validCaseArb.chain((c) => breakageArb(c.meta).map((breakage) => ({ ...c, breakage })));

// ---------------------------------------------------------------------------
// 属性
// ---------------------------------------------------------------------------

describe('Property 2: 出行信息校验', () => {
  it('演示数据中有可选的出发地和目的地组合', () => {
    expect(cityPairs.length).toBeGreaterThan(0);
  });

  it('合法表单一定通过校验，返回值中手机号都是 11 位数字、去程不早于今天、返程不早于去程', () => {
    fc.assert(
      fc.property(validCaseArb, ({ form, meta }) => {
        const r = validateTripRequest(form, { today: meta.today, cities });
        if (!r.ok) throw new Error(`合法表单未通过校验：${JSON.stringify(r.errors)}`);
        const v = r.value;

        // 手机号都是 11 位数字
        const phones = [...v.elders.map((e) => e.phone), v.emergencyContact.phone];
        if (v.pickup.phone !== undefined) phones.push(v.pickup.phone);
        for (const p of phones) expect(p).toMatch(PHONE_RE);

        // 去程日期不早于今天；返程日期（只填天数时补出）不早于去程日期
        expect(isValidDate(v.departDate)).toBe(true);
        expect(diffDays(v.departDate, meta.today)).toBeGreaterThanOrEqual(0);
        expect(v.returnDate).toBeDefined();
        expect(isValidDate(v.returnDate!)).toBe(true);
        expect(diffDays(v.returnDate!, v.departDate)).toBeGreaterThanOrEqual(0);

        // 必填项非空（已去首尾空白）
        const texts = [v.childTitle, v.origin, v.emergencyContact.name, ...v.elders.flatMap((e) => [e.title, e.name, e.dialect])];
        for (const t of texts) {
          expect(t).not.toBe('');
          expect(t).toBe(t.trim());
        }
        expect(v.packageType).toBe(meta.packageType);
        if (!meta.aiRecommend) expect(v.destination).toBeDefined();

        // 1～2 位长辈，主联系人有且只有 1 位
        expect(v.elders).toHaveLength(meta.elderCount);
        expect(v.elders.filter((e) => e.isPrimary)).toHaveLength(1);

        // 探亲出行带有接站人姓名和电话
        if (meta.packageType === 'visit') {
          expect(v.pickup.type).toBe('family');
          expect(v.pickup.name).toBeTruthy();
          expect(v.pickup.phone).toMatch(PHONE_RE);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('合法表单施加任意一种破坏后一定不通过，errors 中包含对应的字段路径', () => {
    fc.assert(
      fc.property(brokenCaseArb, ({ form, meta, breakage }) => {
        const broken = structuredClone(form);
        const expectedPaths = applyBreakage(broken, breakage, meta);
        const r = validateTripRequest(broken, { today: meta.today, cities });
        if (r.ok) throw new Error(`破坏后的表单仍通过校验：${JSON.stringify(broken)}`);
        const keys = Object.keys(r.errors);
        for (const p of expectedPaths) {
          expect(keys).toContain(p);
          expect(typeof r.errors[p]).toBe('string');
          expect(r.errors[p]!.length).toBeGreaterThan(0);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
