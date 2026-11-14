import { describe, expect, it } from 'vitest';
import story from '../../../server/data/demo-story.json';
import { validateTripRequest, type TripCityOption, type TripRequestContext } from '../../../shared/trip-request';
import type { TripRequest } from '../../../shared/types';
import {
  addElder,
  clearDraft,
  emptyForm,
  fieldId,
  formErrors,
  formToInput,
  initialForm,
  inputToForm,
  loadDraft,
  parseDraft,
  patchElder,
  patchForm,
  removeElder,
  requestKey,
  saveDraft,
  type StorageLike,
  type TripForm,
} from './form';

const station = { id: 's', name: '站', city: '', kind: 'rail' };
const CITIES: TripCityOption[] = [
  { city: '北京', isDestination: true, railStations: [station], airports: [station] },
  { city: '广州', isDestination: false, railStations: [station], airports: [station] },
  { city: '杭州', isDestination: true, railStations: [station], airports: [] },
];
const CTX: TripRequestContext = { today: '2026-10-26', cities: CITIES };

const SAMPLE = story.request as TripRequest;

function validate(form: TripForm) {
  return validateTripRequest(formToInput(form), CTX);
}

function errorsOf(form: TripForm): Record<string, string> {
  const r = validate(form);
  return r.ok ? {} : r.errors;
}

/** 一份填好的孝心旅行表单（1 位长辈） */
function filledGift(): TripForm {
  let f = emptyForm('gift');
  f = patchElder(f, 0, { title: '妈妈', name: '陈秀英', phone: '13800000101', dialect: 'yue' });
  return patchForm(f, {
    origin: '广州',
    destination: '北京',
    departDate: '2026-10-28',
    returnDate: '2026-11-01',
    childTitle: '女儿',
    selfName: '林晓',
    selfPhone: '13800000103',
  });
}

function memoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

describe('emptyForm', () => {
  it('1 位长辈且为主联系人；孝心旅行默认接站专车，探亲出行为家人接站；紧急联系人默认是本人', () => {
    const g = emptyForm('gift');
    expect(g.elders).toHaveLength(1);
    expect(g.elders[0]!.isPrimary).toBe(true);
    expect(g.pickupType).toBe('car');
    expect(g.emergencySelf).toBe(true);
    expect(emptyForm('visit').pickupType).toBe('family');
  });
});

describe('表单与出行信息互转', () => {
  it('演示故事的出行信息填进表单再提交，得到同样的出行信息', () => {
    const form = inputToForm(SAMPLE);
    expect(form.packageType).toBe('gift');
    expect(form.elders.map((e) => [e.id, e.title, e.dialect, e.isPrimary])).toEqual([
      ['mom', '妈妈', 'yue', true],
      ['dad', '爸爸', 'yue', false],
    ]);
    expect(form.days).toBe('5');
    expect(form.emergencySelf).toBe(true);
    const r = validate(form);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual(SAMPLE);
  });

  it('探亲出行、其他方言、只填天数、让 AI 推荐都能往返', () => {
    const visit: TripRequest = {
      childTitle: '儿子',
      packageType: 'visit',
      elders: [{ id: 'elder-1', title: '奶奶', name: '王桂兰', age: 80, phone: '13900000001', dialect: '潮汕话', isPrimary: true }],
      origin: '广州',
      destination: '杭州',
      aiRecommend: false,
      departDate: '2026-11-02',
      returnDate: '2026-11-06',
      pickup: { type: 'family', name: '小王', phone: '13900000002' },
      emergencyContact: { name: '小王', phone: '13900000002' },
    };
    const vf = inputToForm(visit);
    expect(vf.elders[0]!.dialect).toBe('other');
    expect(vf.elders[0]!.dialectOther).toBe('潮汕话');
    const rv = validate(vf);
    expect(rv.ok && rv.value).toEqual(visit);

    const ai = inputToForm({ ...SAMPLE, destination: undefined, aiRecommend: true, returnDate: undefined, days: 3 });
    expect(ai.aiRecommend).toBe(true);
    expect(ai.returnDate).toBe('2026-10-30');
    const ra = validate(ai);
    expect(ra.ok).toBe(true);
    if (ra.ok) {
      expect(ra.value.aiRecommend).toBe(true);
      expect(ra.value.destination).toBeUndefined();
      expect(ra.value.returnDate).toBe('2026-10-30');
    }
  });

  it('套餐页指定的套餐优先；不认识的输入按空表单处理', () => {
    expect(inputToForm(SAMPLE, 'visit').packageType).toBe('visit');
    expect(inputToForm(SAMPLE, 'visit').pickupType).toBe('family');
    const junk = inputToForm('not an object');
    expect(junk).toEqual(emptyForm('gift'));
  });
});

describe('校验（与服务端同一套规则，需求 2.3、2.5、2.7）', () => {
  it('空表单：长辈的称呼、姓名、手机号、方言，出发地、目的地、去程日期等必填项都有提示', () => {
    const e = errorsOf(emptyForm('gift'));
    for (const key of [
      'elders.0.title',
      'elders.0.name',
      'elders.0.phone',
      'elders.0.dialect',
      'origin',
      'destination',
      'departDate',
      'childTitle',
      'emergencyContact.name',
      'emergencyContact.phone',
    ]) {
      expect(e).toHaveProperty([key]);
    }
  });

  it('填好的表单通过；手机号不是 11 位、去程早于今天、返程早于去程时有提示', () => {
    expect(validate(filledGift()).ok).toBe(true);
    expect(errorsOf(patchElder(filledGift(), 0, { phone: '1380000010' }))).toHaveProperty(['elders.0.phone']);
    expect(errorsOf(patchForm(filledGift(), { departDate: '2026-10-25' }))).toHaveProperty(['departDate']);
    const back = { ...filledGift(), returnDate: '2026-10-27', days: '' };
    expect(errorsOf(back)).toHaveProperty(['returnDate']);
  });

  it('探亲出行必须填接站人姓名和电话', () => {
    const f = patchForm(filledGift(), { packageType: 'visit' });
    const e = errorsOf(f);
    expect(e).toHaveProperty(['pickup.name']);
    expect(e).toHaveProperty(['pickup.phone']);
    expect(validate(patchForm(f, { pickupName: '小林', pickupPhone: '13800000109' })).ok).toBe(true);
  });

  it('孝心旅行可以选让 AI 推荐，不用填目的地', () => {
    const f = patchForm(filledGift(), { aiRecommend: true });
    expect(f.destination).toBe('');
    const r = validate(f);
    expect(r.ok && r.value.aiRecommend).toBe(true);
  });

  it('紧急联系人默认用本人信息，改成其他家人后用另填的', () => {
    const self = validate(filledGift());
    expect(self.ok && self.value.emergencyContact).toEqual({ name: '林晓', phone: '13800000103' });
    const other = patchForm(filledGift(), { emergencySelf: false, otherName: '林强', otherPhone: '13800000104' });
    const r = validate(other);
    expect(r.ok && r.value.emergencyContact).toEqual({ name: '林强', phone: '13800000104' });
  });
});

describe('formErrors', () => {
  it('紧急联系人的错误显示在对应的输入框旁', () => {
    const errors = { 'emergencyContact.name': '请填写紧急联系人姓名', 'emergencyContact.phone': '紧急联系人手机号应为 11 位数字' };
    expect(formErrors(errors, emptyForm('gift'))).toEqual({ selfName: '请填写您的姓名', selfPhone: '您的手机号应为 11 位数字' });
    const other = { ...emptyForm('gift'), emergencySelf: false };
    expect(formErrors(errors, other)).toEqual({ otherName: errors['emergencyContact.name'], otherPhone: errors['emergencyContact.phone'] });
  });

  it('选“其他方言”没填时，提示显示在另填的输入框旁', () => {
    const f = patchElder(emptyForm('gift'), 0, { dialect: 'other' });
    const e = formErrors(errorsOf(f), f);
    expect(e).toHaveProperty(['elders.0.dialectOther']);
    expect(e).not.toHaveProperty(['elders.0.dialect']);
  });

  it('控件 id 由字段路径生成', () => {
    expect(fieldId('elders.0.phone')).toBe('tf-elders-0-phone');
    expect(fieldId('pickup.name')).toBe('tf-pickup-name');
  });
});

describe('表单联动', () => {
  it('返程日期和游玩天数互相换算，改去程日期时保持天数', () => {
    let f = patchForm(emptyForm('gift'), { departDate: '2026-10-28' });
    f = patchForm(f, { days: '5' });
    expect(f.returnDate).toBe('2026-11-01');
    f = patchForm(f, { returnDate: '2026-10-30' });
    expect(f.days).toBe('3');
    f = patchForm(f, { departDate: '2026-10-29' });
    expect(f.returnDate).toBe('2026-10-31');
    expect(f.days).toBe('3');
  });

  it('换成探亲出行：不能让 AI 推荐，接站改为家人接站', () => {
    const f = patchForm(patchForm(filledGift(), { aiRecommend: true, pickupType: 'none' }), { packageType: 'visit' });
    expect(f.aiRecommend).toBe(false);
    expect(f.pickupType).toBe('family');
  });

  it('长辈最多 2 位、至少 1 位，主联系人始终只有 1 位', () => {
    let f = addElder(emptyForm('gift'));
    expect(f.elders.map((e) => [e.id, e.isPrimary])).toEqual([
      ['elder-1', true],
      ['elder-2', false],
    ]);
    expect(addElder(f).elders).toHaveLength(2);
    f = patchElder(f, 1, { isPrimary: true });
    expect(f.elders.map((e) => e.isPrimary)).toEqual([false, true]);
    f = removeElder(f, 1);
    expect(f.elders.map((e) => [e.id, e.isPrimary])).toEqual([['elder-1', true]]);
    expect(removeElder(f, 0).elders).toHaveLength(1);
  });
});

describe('草稿', () => {
  it('存进去再读出来不变；内容损坏时忽略', () => {
    const storage = memoryStorage();
    const form = filledGift();
    saveDraft(storage, { form });
    expect(loadDraft(storage)).toEqual({ form });
    saveDraft(storage, { form, basedOn: 'k1' });
    expect(loadDraft(storage)).toEqual({ form, basedOn: 'k1' });
    clearDraft(storage);
    expect(loadDraft(storage)).toBeUndefined();
    expect(parseDraft('{oops')).toBeUndefined();
    expect(parseDraft(JSON.stringify({ form: { packageType: 'tour' } }))).toBeUndefined();
    // 缺字段时补上默认值
    const partial = parseDraft(JSON.stringify({ form: { packageType: 'visit', elders: [{ id: 'a', title: '妈妈' }] } }));
    expect(partial?.form.elders[0]).toMatchObject({ id: 'a', title: '妈妈', isPrimary: true, phone: '' });
    expect(partial?.form.pickupType).toBe('family');
  });

  it('打开填写页：草稿基于当前出行信息时用草稿，否则状态里的出行信息优先，都没有时为空表单', () => {
    const draftForm = patchForm(filledGift(), { note: '草稿里的备注' });
    // 还没提交过：用草稿
    expect(initialForm({ form: draftForm }, undefined, undefined).note).toBe('草稿里的备注');
    // 状态里已有出行信息，草稿是提交前的：以状态为准
    expect(initialForm({ form: draftForm }, SAMPLE, undefined).note).toBe(SAMPLE.note);
    // 草稿是基于当前出行信息修改的：用草稿
    expect(initialForm({ form: draftForm, basedOn: requestKey(SAMPLE) }, SAMPLE, undefined).note).toBe('草稿里的备注');
    // 草稿基于另一份出行信息（如一键重置前）且现在没有出行信息：空表单
    expect(initialForm({ form: draftForm, basedOn: 'old' }, undefined, 'visit')).toEqual(emptyForm('visit'));
    // 套餐页刚选的套餐覆盖草稿里的
    expect(initialForm({ form: draftForm }, undefined, 'visit').packageType).toBe('visit');
  });

  it('requestKey：同样的出行信息得到同样的指纹', () => {
    expect(requestKey(undefined)).toBeUndefined();
    expect(requestKey(SAMPLE)).toBe(requestKey(JSON.parse(JSON.stringify(SAMPLE)) as TripRequest));
    expect(requestKey(SAMPLE)).not.toBe(requestKey({ ...SAMPLE, budget: 9000 }));
  });
});
