import { describe, expect, it } from 'vitest';
import { TripRequestShapeSchema } from '../server/dataset/schema';
import {
  DEFAULT_HOME_TO_STATION_MIN,
  profileFromTripRequest,
  validateTripRequest,
  type TripCityOption,
  type TripRequestErrors,
} from './trip-request';
import type { TripRequest } from './types';

const cities: TripCityOption[] = [
  { city: '北京', isDestination: true, railStations: [{ id: 'bj-west' }], airports: [{ id: 'pkx' }] },
  { city: '广州', isDestination: false, railStations: [{ id: 'gz-south' }], airports: [{ id: 'can' }] },
  { city: '杭州', isDestination: true, railStations: [{ id: 'hz-east' }], airports: [] },
  { city: '三亚', isDestination: false, railStations: [], airports: [] },
];
const today = '2026-10-26';
const ctx = { today, cities };

/** 演示故事的表单（孝心旅行，广州 → 北京，周三去周日回） */
function demoForm(): Record<string, any> {
  return {
    childTitle: '女儿',
    packageType: 'gift',
    elders: [
      { id: 'mom', title: '妈妈', name: '陈秀英', age: 66, phone: '13800000101', idNo: '4401**********0028', dialect: 'yue', isPrimary: true },
      { id: 'dad', title: '爸爸', name: '林国强', age: 70, phone: '13800000102', dialect: 'yue', isPrimary: false },
    ],
    origin: '广州',
    destination: '北京',
    aiRecommend: false,
    departDate: '2026-10-28',
    returnDate: '2026-11-01',
    homeToStationMin: 50,
    budget: 8000,
    pickup: { type: 'car' },
    emergencyContact: { name: '林晓', phone: '13800000103' },
    note: '结婚 40 周年',
  };
}

function visitForm(): Record<string, any> {
  return {
    ...demoForm(),
    packageType: 'visit',
    destination: '杭州',
    pickup: { type: 'family', name: '林晓', phone: '13800000103' },
  };
}

function check(mutate: (f: Record<string, any>) => void, make = demoForm) {
  const f = make();
  mutate(f);
  return validateTripRequest(f, ctx);
}

function valueOf(mutate: (f: Record<string, any>) => void, make = demoForm): TripRequest {
  const r = check(mutate, make);
  if (!r.ok) throw new Error(`应当通过校验，实际错误：${JSON.stringify(r.errors)}`);
  return r.value;
}

function errorsOf(mutate: (f: Record<string, any>) => void, make = demoForm): TripRequestErrors {
  const r = check(mutate, make);
  if (r.ok) throw new Error('应当校验失败，实际通过了');
  return r.errors;
}

describe('validateTripRequest：整体', () => {
  it('演示故事的信息通过校验，结果符合 TripRequest 的结构', () => {
    const value = valueOf(() => {});
    expect(value).toEqual(demoForm());
    expect(TripRequestShapeSchema.safeParse(value).success).toBe(true);
    expect(DEFAULT_HOME_TO_STATION_MIN).toBe(60);
  });

  it('字符串去首尾空格，空字符串视为未填，数字可以是字符串', () => {
    const value = valueOf((f) => {
      f.childTitle = '  女儿 ';
      f.elders[0].name = ' 陈秀英 ';
      f.elders[0].age = '66';
      f.elders[1].age = '';
      f.elders[1].idNo = '   ';
      f.budget = ' 8000 ';
      f.homeToStationMin = '';
      f.note = '   ';
    });
    expect(value.childTitle).toBe('女儿');
    expect(value.elders[0]).toMatchObject({ name: '陈秀英', age: 66 });
    expect(value.elders[1]).not.toHaveProperty('age');
    expect(value.elders[1]).not.toHaveProperty('idNo');
    expect(value.budget).toBe(8000);
    expect(value).not.toHaveProperty('homeToStationMin');
    expect(value).not.toHaveProperty('note');
    expect(errorsOf((f) => (f.childTitle = '   '))).toHaveProperty('childTitle');
  });

  it('不是对象时不抛错，列出所有必填项', () => {
    const r = validateTripRequest(null, ctx);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    for (const key of ['packageType', 'childTitle', 'elders', 'origin', 'destination', 'departDate', 'returnDate', 'emergencyContact.name', 'emergencyContact.phone']) {
      expect(r.errors).toHaveProperty(key);
    }
  });

  it('一次给出多个字段的问题', () => {
    const errors = errorsOf((f) => {
      f.elders[1].phone = '1380000010';
      f.departDate = '2026-10-25';
      f.note = '';
    });
    expect(Object.keys(errors).sort()).toEqual(['departDate', 'elders.1.phone']);
  });
});

describe('validateTripRequest：出行长辈', () => {
  it('1～2 位长辈', () => {
    expect(errorsOf((f) => (f.elders = []))).toHaveProperty('elders');
    expect(errorsOf((f) => f.elders.push({ ...f.elders[1], id: 'grandma', isPrimary: false }))).toHaveProperty('elders');
    expect(valueOf((f) => f.elders.pop()).elders).toHaveLength(1);
  });

  it('主联系人有且只有 1 位；只有 1 位长辈时自动设为主联系人', () => {
    expect(errorsOf((f) => (f.elders[0].isPrimary = false)).elders).toMatch(/主联系人/);
    expect(errorsOf((f) => (f.elders[1].isPrimary = true)).elders).toMatch(/主联系人/);
    const single = valueOf((f) => {
      f.elders = [{ ...f.elders[1], isPrimary: undefined }];
    });
    expect(single.elders[0]!.isPrimary).toBe(true);
  });

  it('称呼、姓名、手机号、会讲的语言或方言必填', () => {
    for (const field of ['title', 'name', 'phone', 'dialect']) {
      expect(errorsOf((f) => delete f.elders[1][field])).toHaveProperty(`elders.1.${field}`);
      expect(errorsOf((f) => (f.elders[0][field] = ' '))).toHaveProperty(`elders.0.${field}`);
    }
    expect(errorsOf((f) => delete f.elders[1].phone)['elders.1.phone']).toBe('请填写手机号');
  });

  it('手机号必须是 11 位数字', () => {
    expect(errorsOf((f) => (f.elders[1].phone = '1380000010'))['elders.1.phone']).toBe('手机号应为 11 位数字');
    expect(errorsOf((f) => (f.elders[0].phone = '138000001011'))).toHaveProperty('elders.0.phone');
    expect(errorsOf((f) => (f.elders[0].phone = '1380000010a'))).toHaveProperty('elders.0.phone');
    expect(errorsOf((f) => (f.elders[0].phone = '138-0000-010'))).toHaveProperty('elders.0.phone');
    expect(valueOf((f) => (f.elders[0].phone = ' 13800000101 ')).elders[0]!.phone).toBe('13800000101');
  });

  it('年龄可以不填，填写时为 40～110 的整数', () => {
    expect(valueOf((f) => delete f.elders[0].age).elders[0]).not.toHaveProperty('age');
    expect(valueOf((f) => (f.elders[0].age = 40)).elders[0]!.age).toBe(40);
    expect(valueOf((f) => (f.elders[0].age = 110)).elders[0]!.age).toBe(110);
    for (const age of [39, 111, 66.5, 'abc', -1]) {
      expect(errorsOf((f) => (f.elders[0].age = age))).toHaveProperty('elders.0.age');
    }
  });

  it('不填编号时按顺序生成，编号重复时报错', () => {
    const value = valueOf((f) => f.elders.forEach((e: Record<string, unknown>) => delete e.id));
    expect(value.elders.map((e) => e.id)).toEqual(['elder-1', 'elder-2']);
    expect(errorsOf((f) => (f.elders[1].id = 'mom'))).toHaveProperty('elders.1.id');
  });
});

describe('validateTripRequest：出发地和目的地', () => {
  it('出发地必填，且必须是有车站或机场的城市', () => {
    expect(errorsOf((f) => delete f.origin)).toHaveProperty('origin');
    expect(errorsOf((f) => (f.origin = '成都'))).toHaveProperty('origin');
    expect(errorsOf((f) => (f.origin = '三亚'))).toHaveProperty('origin');
    expect(valueOf((f) => (f.origin = '广州市')).origin).toBe('广州');
  });

  it('目的地必填，且必须是预置目的地', () => {
    expect(errorsOf((f) => delete f.destination)).toHaveProperty('destination');
    expect(errorsOf((f) => ((f.origin = '北京'), (f.destination = '广州')))).toHaveProperty('destination');
    expect(errorsOf((f) => (f.destination = '上海'))).toHaveProperty('destination');
    expect(valueOf((f) => (f.destination = '杭州')).destination).toBe('杭州');
  });

  it('出发地与目的地不能相同', () => {
    expect(errorsOf((f) => (f.origin = '北京')).destination).toBe('目的地不能和出发地相同');
  });

  it('孝心旅行选择让 AI 推荐时可以不填目的地', () => {
    const value = valueOf((f) => {
      f.aiRecommend = true;
      delete f.destination;
    });
    expect(value.aiRecommend).toBe(true);
    expect(value).not.toHaveProperty('destination');
    // 选了让 AI 推荐，填过的目的地不再带上
    expect(valueOf((f) => (f.aiRecommend = true))).not.toHaveProperty('destination');
  });

  it('探亲出行不能让 AI 推荐，必须填目的地', () => {
    expect(
      errorsOf((f) => {
        f.aiRecommend = true;
        delete f.destination;
      }, visitForm),
    ).toHaveProperty('destination');
    expect(valueOf((f) => (f.aiRecommend = true), visitForm).aiRecommend).toBe(false);
  });
});

describe('validateTripRequest：日期和天数', () => {
  it('去程日期必填，不早于演示时钟当天', () => {
    expect(errorsOf((f) => delete f.departDate)).toHaveProperty('departDate');
    expect(errorsOf((f) => (f.departDate = '2026/10/28'))).toHaveProperty('departDate');
    expect(errorsOf((f) => (f.departDate = '2026-10-25')).departDate).toMatch(/不能早于今天/);
    expect(valueOf((f) => (f.departDate = today)).departDate).toBe(today);
  });

  it('返程日期不早于去程日期', () => {
    expect(errorsOf((f) => (f.returnDate = '2026-10-27')).returnDate).toBe('返程日期不能早于去程日期');
    expect(errorsOf((f) => (f.returnDate = '2026-11-31'))).toHaveProperty('returnDate');
    expect(valueOf((f) => (f.returnDate = '2026-10-28')).returnDate).toBe('2026-10-28');
  });

  it('返程日期和游玩天数至少填一个', () => {
    const errors = errorsOf((f) => delete f.returnDate);
    expect(errors.returnDate).toBe('请填写返程日期或游玩天数');
    expect(errors).toHaveProperty('days');
  });

  it('只填游玩天数时补出返程日期 = 去程日期 + 天数 − 1', () => {
    const value = valueOf((f) => {
      delete f.returnDate;
      f.days = 5;
    });
    expect(value).toMatchObject({ departDate: '2026-10-28', returnDate: '2026-11-01', days: 5 });
    expect(valueOf((f) => ((f.returnDate = ''), (f.days = '1'))).returnDate).toBe('2026-10-28');
  });

  it('游玩天数为 1～15 的整数，同时填写时要和返程日期一致', () => {
    for (const days of [0, 16, 2.5, 'abc']) {
      expect(errorsOf((f) => ((f.returnDate = undefined), (f.days = days)))).toHaveProperty('days');
    }
    expect(valueOf((f) => ((f.returnDate = undefined), (f.days = 15))).returnDate).toBe('2026-11-11');
    expect(errorsOf((f) => (f.days = 4)).days).toMatch(/不一致/);
    expect(valueOf((f) => (f.days = 5)).days).toBe(5);
  });
});

describe('validateTripRequest：接站、紧急联系人和其他', () => {
  it('探亲出行必须由家人接站，并填写接站人姓名和 11 位手机号', () => {
    expect(valueOf(() => {}, visitForm).pickup).toEqual({ type: 'family', name: '林晓', phone: '13800000103' });
    expect(errorsOf((f) => (f.pickup = { type: 'car', name: '林晓', phone: '13800000103' }), visitForm)).toHaveProperty('pickup.type');
    const missing = errorsOf((f) => (f.pickup = { type: 'family' }), visitForm);
    expect(missing).toHaveProperty('pickup.name');
    expect(missing).toHaveProperty('pickup.phone');
    expect(errorsOf((f) => (f.pickup.phone = '1380000010'), visitForm)).toHaveProperty('pickup.phone');
    // 没有选接站方式时按家人接站处理
    expect(errorsOf((f) => delete f.pickup, visitForm)).toHaveProperty('pickup.name');
  });

  it('孝心旅行的接站可以不填，默认接站专车；不接站时不带接站人', () => {
    expect(valueOf((f) => delete f.pickup).pickup).toEqual({ type: 'car' });
    expect(valueOf((f) => (f.pickup = { type: 'none', name: '林晓' })).pickup).toEqual({ type: 'none' });
    expect(errorsOf((f) => (f.pickup = { type: 'family', phone: '123' }))).toHaveProperty('pickup.phone');
  });

  it('紧急联系人姓名和 11 位手机号必填', () => {
    expect(errorsOf((f) => delete f.emergencyContact)).toMatchObject({
      'emergencyContact.name': expect.any(String),
      'emergencyContact.phone': expect.any(String),
    });
    expect(errorsOf((f) => (f.emergencyContact.phone = '1380000010a'))).toHaveProperty('emergencyContact.phone');
  });

  it('从家到出发站的时间可以不填，填写时为 5～300 的整数', () => {
    expect(valueOf((f) => delete f.homeToStationMin)).not.toHaveProperty('homeToStationMin');
    expect(valueOf((f) => (f.homeToStationMin = 5)).homeToStationMin).toBe(5);
    expect(valueOf((f) => (f.homeToStationMin = 300)).homeToStationMin).toBe(300);
    for (const v of [4, 301, 30.5]) expect(errorsOf((f) => (f.homeToStationMin = v))).toHaveProperty('homeToStationMin');
  });

  it('预算可以不填，填写时为 500～200000', () => {
    expect(valueOf((f) => delete f.budget)).not.toHaveProperty('budget');
    expect(valueOf((f) => (f.budget = 500)).budget).toBe(500);
    expect(valueOf((f) => (f.budget = 200000)).budget).toBe(200000);
    for (const v of [499, 200001, 'abc']) expect(errorsOf((f) => (f.budget = v))).toHaveProperty('budget');
  });

  it('补充说明不超过 200 字', () => {
    expect(valueOf((f) => (f.note = '好'.repeat(200))).note).toHaveLength(200);
    expect(errorsOf((f) => (f.note = '好'.repeat(201)))).toHaveProperty('note');
  });

  it('套餐类型和下单人称呼必填', () => {
    expect(errorsOf((f) => (f.packageType = 'tour'))).toHaveProperty('packageType');
    expect(errorsOf((f) => delete f.childTitle)).toHaveProperty('childTitle');
  });
});

describe('profileFromTripRequest', () => {
  it('每位长辈一条语言画像，有同行长辈时在主联系人名下加一条同行', () => {
    const items = profileFromTripRequest(valueOf(() => {}));
    expect(items).toEqual([
      { id: 'form-mom-language', elderId: 'mom', dimension: 'language', text: '会讲粤语', source: 'form' },
      { id: 'form-dad-language', elderId: 'dad', dimension: 'language', text: '会讲粤语', source: 'form' },
      { id: 'form-mom-companion', elderId: 'mom', dimension: 'companion', text: '和爸爸一起出行', source: 'form' },
    ]);
  });

  it('只有 1 位长辈时没有同行画像；不认识的方言代码按原文显示', () => {
    const items = profileFromTripRequest(
      valueOf((f) => {
        f.elders = [{ ...f.elders[1], dialect: '潮汕话', isPrimary: true }];
      }),
    );
    expect(items).toEqual([{ id: 'form-dad-language', elderId: 'dad', dimension: 'language', text: '会讲潮汕话', source: 'form' }]);
  });
});
