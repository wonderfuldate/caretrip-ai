// 长辈问答核心的单元测试：模型输出的解析和兜底、没听清楚时的常见问题按钮、交给模型的出行资料和规则。
import { describe, expect, it } from 'vitest';
import { pickFaq } from '../../shared/now-card';
import { timeOf } from '../../shared/time';
import { loadRealDataset } from '../orders/test-plan';
import {
  buildElderQaContext,
  buildElderQaDeveloper,
  elderQaRules,
  faqSceneOn,
  interpretQaOutput,
  meaningfulLength,
  parseQaJson,
  pickRetryFaqs,
} from './qa';
import { demoQaState } from './test-qa-fixture';

const ds = loadRealDataset();
const TOUR_DAY = '2026-10-29T07:30:00+08:00';
const TRAVEL_DAY = '2026-10-28T07:00:00+08:00';

describe('模型输出的解析', () => {
  it('合法 JSON（含 ```json 代码块）：取出三个字段；普通话对照为空时用方言回答代替', () => {
    const json = { answerDialect: '今日去故宫，08:20 出门。', answerMandarin: '今天去故宫，08:20 出门。', unsure: false };
    expect(parseQaJson(JSON.stringify(json))).toEqual(json);
    expect(parseQaJson(`\`\`\`json\n${JSON.stringify(json)}\n\`\`\``)).toEqual(json);
    expect(parseQaJson('{"answerDialect":"听日 07:40 出门。","answerMandarin":"","unsure":false}')).toEqual({
      answerDialect: '听日 07:40 出门。',
      answerMandarin: '听日 07:40 出门。',
      unsure: false,
    });
    expect(parseQaJson('{"answerDialect":"  ","answerMandarin":"x","unsure":false}')).toBeUndefined();
    expect(parseQaJson('{"answerDialect":1}')).toBeUndefined();
    expect(parseQaJson('今日去故宫')).toBeUndefined();
  });

  it('unsure 为 true：讲明不确定，并引导用求助卡或打给子女；已经讲了的不重复', () => {
    const a = interpretQaOutput('{"answerDialect":"资料入面冇呢个。","answerMandarin":"资料里没有这个。","unsure":true}', 'yue', '女儿');
    expect(a).toMatchObject({ unsure: true, parsed: true });
    expect(a.answerDialect).toBe('呢个我唔确定。资料入面冇呢个。你可以点“求助”问工作人员，或者打俾女儿。');
    expect(a.answerMandarin).toBe('这个我不确定。资料里没有这个。您可以点“求助”问工作人员，或者打给女儿。');

    const done = '呢个我唔确定，你可以点“求助”问工作人员，或者打俾女儿。';
    const b = interpretQaOutput(JSON.stringify({ answerDialect: done, answerMandarin: '这个我不确定，请点求助。', unsure: true }), 'yue', '女儿');
    expect(b.answerDialect).toBe(done);
    expect(b.answerMandarin).toBe('这个我不确定，请点求助。');
  });

  it('不是 JSON 的纯文字当作回答；空输出或坏掉的 JSON 按不确定处理', () => {
    expect(interpretQaOutput('今日去故宫，08:20 出门。', 'yue', '女儿')).toEqual({
      answerDialect: '今日去故宫，08:20 出门。',
      answerMandarin: '今日去故宫，08:20 出门。',
      unsure: false,
      parsed: false,
    });
    for (const text of ['', '  ', '{"answerDialect":"今日去', '{"foo":1}']) {
      const r = interpretQaOutput(text, 'yue', '女儿');
      expect(r, text).toMatchObject({ unsure: true, parsed: false });
      expect(r.answerDialect).toBe('呢个我唔确定。你可以点“求助”问工作人员，或者打俾女儿。');
      expect(r.answerMandarin).toBe('这个我不确定。您可以点“求助”问工作人员，或者打给女儿。');
    }
    // 不是粤语的长辈用普通话兜底
    expect(interpretQaOutput('', 'cmn', '儿子').answerDialect).toBe('这个我不确定。您可以点“求助”问工作人员，或者打给儿子。');
  });

  it('meaningfulLength 不计空白和标点', () => {
    expect(meaningfulLength(' 。？ ')).toBe(0);
    expect(meaningfulLength('嗯。')).toBe(1);
    expect(meaningfulLength('我哋几点出门？')).toBe(6);
  });
});

describe('没听清楚时的常见问题按钮', () => {
  const card = demoQaState(ds, TOUR_DAY).tripCard!;
  const ids = (date: string) => pickRetryFaqs(card, ds, date).map((f) => f.id);

  it('按当天的场景挑 3～4 个：乘车日和出发前问出门，游玩日问今天去哪，其余问天气、酒店等', () => {
    expect(faqSceneOn(card, '2026-10-28')).toBe('travelDay');
    expect(faqSceneOn(card, '2026-10-27')).toBe('travelDay');
    expect(faqSceneOn(card, '2026-10-29')).toBe('tourDay');
    expect(faqSceneOn(card, '2026-11-05')).toBe('any');
    expect(ids('2026-10-28')).toEqual(['faq-leave', 'faq-packing', 'faq-gate', 'faq-seat']);
    expect(ids('2026-10-27')).toEqual(['faq-leave', 'faq-packing', 'faq-gate', 'faq-seat']);
    expect(ids('2026-10-29')).toEqual(['faq-today', 'faq-weather', 'faq-hotel', 'faq-medicine']);
    expect(ids('2026-11-05')).toEqual(['faq-weather', 'faq-hotel', 'faq-medicine', 'faq-return']);
    const buttons = pickRetryFaqs(card, ds, '2026-10-29');
    expect(buttons[0]).toEqual({ id: 'faq-today', label: '今日去边度？' });
  });

  it('只给行程卡里有答案的问题，不够 3 个时用其他问题补足', () => {
    const partial = { ...card, faq: card.faq.filter((f) => ['faq-today', 'faq-leave', 'faq-return'].includes(f.id)) };
    // 游玩日先取游玩日和通用的（今天去哪、哪天回家），再用乘车日的（几点出门）补足
    expect(pickRetryFaqs(partial, ds, '2026-10-29').map((f) => f.id)).toEqual(['faq-today', 'faq-return', 'faq-leave']);
  });
});

describe('交给模型的出行资料', () => {
  it('游玩日：今天和明天的安排、景点资料、天气、酒店、画像和常见问题的标准答案', () => {
    const state = demoQaState(ds, TOUR_DAY);
    const text = buildElderQaContext(state, ds, TOUR_DAY);
    const w = ds.getWeather('北京', '2026-10-29')!;
    const palace = ds.getAttraction('bj-palace-museum')!;
    expect(text).toContain('现在（演示时间）：10月29日周四 07:30');
    expect(text).toContain('【今天的安排】10月29日周四');
    expect(text).toContain('【明天的安排】10月30日周五');
    expect(text).toContain('八达岭');
    expect(text).toContain(`- 故宫博物院（10月29日 周四）：`);
    expect(text).toContain(palace.entrance);
    expect(text).toContain(`北京 10月29日周四（今天）：${w.weather}，${w.tempLow}～${w.tempHigh}℃`);
    expect(text).toContain(w.clothing);
    expect(text).toContain(state.plan!.hotel!.name);
    expect(text).toContain('妈妈·行动能力：膝盖不好，爬不了台阶');
    expect(text).toContain(pickFaq(state.tripCard!.faq, 'faq-today', '2026-10-29')!.answerMandarin);
    // 今天和明天都不乘车：不列车站和机场
    expect(text).not.toContain('【车站和机场】');
  });

  it('乘车日：车次、出门时间、座位、当前陪行步骤、接站和出发站的资料', () => {
    const state = demoQaState(ds, TRAVEL_DAY);
    const text = buildElderQaContext(state, ds, TRAVEL_DAY);
    const leg = state.tripCard!.legs.find((l) => l.direction === 'outbound')!;
    const from = ds.getStation(state.plan!.legs.find((l) => l.id === leg.legId)!.fromId)!;
    expect(text).toContain(`去程：高铁 ${leg.productId}`);
    expect(text).toContain(`建议 10月28日周三（今天） ${timeOf(leg.leaveAt)} 出门`);
    expect(text).toContain(`座位 ${leg.seatText}`);
    expect(text).toContain(`陪行进行到第 1 步“${leg.steps[0]!.title}”`);
    expect(text).toContain(`【车站和机场】`);
    expect(text).toContain(`- ${from.name}：`);
    expect(text).toContain(from.priorityService.location);
    expect(text).toContain(`接站专车：${state.plan!.pickup!.name}`);
  });

  it('规则：只依据资料、粤语口语简短作答、不确定时引导求助或打给子女、只输出 JSON', () => {
    const rules = elderQaRules({ elderTitle: '妈妈', childTitle: '女儿', dialect: 'yue' });
    expect(rules).toContain('只依据下面【出行资料】回答');
    expect(rules).toContain('广州话');
    expect(rules).toContain('不超过 60 个字');
    expect(rules).toContain('“打给女儿”');
    expect(rules).toContain('"unsure"');
    const dev = buildElderQaDeveloper(demoQaState(ds, TOUR_DAY), ds, TOUR_DAY);
    expect(dev.startsWith('你是“孝行”App 里陪长辈出行的语音助手。正在问你问题的是妈妈')).toBe(true);
    expect(dev).toContain('\n\n【出行资料】\n现在（演示时间）');
  });
});
