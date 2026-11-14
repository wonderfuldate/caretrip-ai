import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ElderAskAnswer, ElderAskResponse, ElderAskRetry, ElderFaqButton } from '../../../../shared/types';
import {
  askRequestOf,
  failedScreen,
  faqsOf,
  isTooShort,
  linesOf,
  MAX_FAQS,
  MIN_HOLD_MS,
  noMicScreen,
  screenOfResponse,
  speechOfScreen,
  TALK_SPEECH_PREFIX,
  TALK_TEXT,
  talkLabel,
  talkSpeechKey,
  tooShortSpeech,
} from './logic';

const answer = (patch: Partial<ElderAskAnswer> = {}): ElderAskAnswer => ({
  ok: true,
  recognized: true,
  source: 'model',
  question: '我哋几点出门',
  answerDialect: '明朝 07:30 出门。坐 G66 去北京。',
  answerMandarin: '明天 07:30 出门。坐 G66 去北京。',
  unsure: false,
  audioUrl: '/media/tts/a.mp3',
  ms: 1200,
  ...patch,
});

const faqs: ElderFaqButton[] = [
  { id: 'when-leave', label: '几点出门' },
  { id: 'seat', label: '坐几号车厢' },
  { id: 'weather', label: '北京冻唔冻' },
  { id: 'toilet', label: '厕所喺边' },
  { id: 'hotel', label: '住边度' },
];

const retry = (patch: Partial<ElderAskRetry> = {}): ElderAskRetry => ({
  ok: true,
  recognized: false,
  reason: 'empty',
  retryDialect: '我冇听清楚，唔该再讲一次。或者点下面嘅问题。',
  retryMandarin: '我没听清楚，请再说一次。也可以点下面的问题。',
  retryAudioUrl: '/media/tts/r.mp3',
  faqs: faqs.slice(0, 3),
  ms: 300,
  ...patch,
});

describe('isTooShort', () => {
  it('录音不到 0.5 秒算误触', () => {
    expect(isTooShort(0)).toBe(true);
    expect(isTooShort(MIN_HOLD_MS - 1)).toBe(true);
    expect(isTooShort(MIN_HOLD_MS)).toBe(false);
    expect(isTooShort(30_000)).toBe(false);
    expect(isTooShort(Number.NaN)).toBe(true);
  });
});

describe('talkLabel', () => {
  it('平时、正在听、误触提示', () => {
    expect(talkLabel('idle')).toBe('点一下，问问小行');
    expect(talkLabel('holding')).toBe('正在听…');
    expect(talkLabel('hint')).toBe('没听到，请再点一下');
  });
});

describe('screenOfResponse', () => {
  it('听懂了：您问 + 按句分行的方言回答，播服务端语音', () => {
    const s = screenOfResponse(answer(), 'yue', 3);
    expect(s).toEqual({
      kind: 'answer',
      question: '我哋几点出门',
      lines: ['明朝 07:30 出门。', '坐 G66 去北京。'],
      speech: { url: '/media/tts/a.mp3', text: '明朝 07:30 出门。坐 G66 去北京。', lang: 'yue', key: talkSpeechKey('answer', 3) },
    });
  });

  it('没有语音时由浏览器朗读方言文字', () => {
    const s = screenOfResponse(answer({ audioUrl: undefined }), 'cmn', 1);
    expect(speechOfScreen(s)).toEqual({ text: '明朝 07:30 出门。坐 G66 去北京。', lang: 'cmn', key: talkSpeechKey('answer', 1) });
  });

  it('不确定的回答照常显示（服务端已加上求助和打给子女的引导）', () => {
    const text = '呢个我唔确定。你可以点“求助”问工作人员，或者打俾女儿。';
    const s = screenOfResponse(answer({ unsure: true, answerDialect: text }), 'yue', 2);
    expect(s.kind === 'answer' && s.lines.join('')).toBe(text);
  });

  it('没听清：请再说一次 + 常见问题按钮', () => {
    const s = screenOfResponse(retry(), 'yue', 5);
    expect(s).toMatchObject({
      kind: 'choose',
      lines: ['我冇听清楚，唔该再讲一次。', '或者点下面嘅问题。'],
      faqs: faqs.slice(0, 3),
      loading: false,
      speech: { url: '/media/tts/r.mp3', key: talkSpeechKey('retry', 5) },
    });
  });

  it('常见问题最多 4 个', () => {
    const s = screenOfResponse(retry({ faqs }), 'yue', 1);
    expect(s.kind === 'choose' && s.faqs.map((f) => f.id)).toEqual(['when-leave', 'seat', 'weather', 'toilet']);
  });
});

describe('faqsOf', () => {
  it('去掉空的和重复的，保持顺序', () => {
    expect(
      faqsOf([
        { id: 'a', label: ' 甲 ' },
        { id: '', label: '空编号' },
        { id: 'b', label: '  ' },
        { id: 'a', label: '重复' },
        { id: 'c', label: '丙' },
      ]),
    ).toEqual([
      { id: 'a', label: '甲' },
      { id: 'c', label: '丙' },
    ]);
    expect(faqsOf(undefined)).toEqual([]);
  });
});

describe('noMicScreen、failedScreen', () => {
  it('录不了音：先显示加载中，拿到按钮后显示按钮；不是 https 时附上地址', () => {
    const loading = noMicScreen('yue', 1, { httpsUrl: 'https://10.0.0.1:8443/elder' });
    expect(loading).toMatchObject({ kind: 'choose', lines: [TALK_TEXT.noMic], faqs: [], loading: true, httpsUrl: 'https://10.0.0.1:8443/elder' });
    expect(speechOfScreen(loading)).toMatchObject({ lang: 'yue', key: talkSpeechKey('nomic', 1) });
    expect(speechOfScreen(loading)?.url).toBeUndefined();

    const ready = noMicScreen('cmn', 1, { faqs });
    expect(ready).toMatchObject({ loading: false, faqs: faqs.slice(0, MAX_FAQS) });
    expect(ready.kind === 'choose' && ready.httpsUrl).toBeUndefined();
  });

  it('出错：没有成功，请再说一次（用方言朗读）', () => {
    const s = failedScreen('yue', 4);
    expect(s).toMatchObject({ kind: 'failed', lines: [TALK_TEXT.failed] });
    expect(speechOfScreen(s)).toMatchObject({ lang: 'yue', key: talkSpeechKey('failed', 4) });
    expect(speechOfScreen({ kind: 'waiting' })).toBeUndefined();
    expect(speechOfScreen(undefined)).toBeUndefined();
  });

  it('误触提示的语音', () => {
    expect(tooShortSpeech('cmn', 2)).toEqual({ text: '还没听到，请再点一下，说完再点说好了。', lang: 'cmn', key: talkSpeechKey('short', 2) });
  });
});

describe('askRequestOf', () => {
  const wav = new Blob([new Uint8Array(64)], { type: 'audio/wav' });

  it('浏览器识别出文字时只发文字（包括空字符串），否则发录音', () => {
    expect(askRequestOf(wav, '今日去边度')).toEqual({ kind: 'json', body: { text: '今日去边度' } });
    expect(askRequestOf(wav, '  ')).toEqual({ kind: 'json', body: { text: '' } });
    expect(askRequestOf(undefined, '天气')).toEqual({ kind: 'json', body: { text: '天气' } });
    expect(askRequestOf(wav, undefined)).toEqual({ kind: 'audio', audio: wav });
  });

  it('什么都没有时不发送', () => {
    expect(askRequestOf(undefined, undefined)).toBeUndefined();
    expect(askRequestOf(new Blob([]), undefined)).toBeUndefined();
  });

  it('文字最多 200 字（与服务端的限制一致）', () => {
    const r = askRequestOf(undefined, '问'.repeat(250));
    expect(r?.kind === 'json' && 'text' in r.body && r.body.text.length).toBe(200);
  });
});

describe('linesOf', () => {
  it('按句分行，没有句末标点时整段一行，空文字没有行', () => {
    expect(linesOf('第一句。第二句？第三句')).toEqual(['第一句。', '第二句？', '第三句']);
    expect(linesOf('  ')).toEqual([]);
  });
});

// 属性：任何服务端回答都变成一屏，大字不丢字、常见问题不超过 4 个且顺序不变、语音用长辈的方言、标识带问答前缀
// **Validates: Requirements 12.2, 12.5**
describe('screenOfResponse 属性', () => {
  const text = fc
    .array(fc.constantFrom('明朝', '07:30', '出门', '坐', 'G66', '北京', '冻', '。', '？', '！', '，', ' '), { minLength: 1, maxLength: 20 })
    .map((parts) => parts.join(''))
    .filter((t) => /[^\s。？！，]/.test(t));
  const faqArb = fc.uniqueArray(
    fc.record({ id: fc.stringMatching(/^[a-z]{1,6}$/), label: fc.constantFrom('几点出门', '坐几号车厢', '北京冻唔冻', '厕所喺边') }),
    { selector: (f) => f.id, maxLength: 6 },
  );
  const response: fc.Arbitrary<ElderAskResponse> = fc.oneof(
    fc.record({ text, url: fc.option(fc.constant('/media/tts/x.mp3'), { nil: undefined }) }).map(({ text: t, url }) =>
      answer({ answerDialect: t, audioUrl: url }),
    ),
    fc.record({ text, faqs: faqArb, url: fc.option(fc.constant('/media/tts/y.mp3'), { nil: undefined }) }).map(({ text: t, faqs: f, url }) =>
      retry({ retryDialect: t, faqs: f, retryAudioUrl: url }),
    ),
  );

  it('大字完整、常见问题 ≤ 4 个、语音方言和标识正确', () => {
    fc.assert(
      fc.property(response, fc.constantFrom('yue' as const, 'cmn' as const), fc.nat(1000), (res, lang, seq) => {
        const s = screenOfResponse(res, lang, seq);
        const dialect = res.recognized ? res.answerDialect : res.retryDialect;
        // 分句时会去掉空白和孤立的句末标点，其余文字一个不少
        const squash = (v: string) => v.replace(/[\s。？！]+/g, '');
        expect(s.kind).toBe(res.recognized ? 'answer' : 'choose');
        if (s.kind !== 'answer' && s.kind !== 'choose') return;
        expect(squash(s.lines.join(''))).toBe(squash(dialect));
        expect(s.speech.lang).toBe(lang);
        expect(s.speech.key.startsWith(TALK_SPEECH_PREFIX)).toBe(true);
        expect(s.speech.url).toBe(res.recognized ? res.audioUrl : res.retryAudioUrl);
        if (s.kind === 'choose' && !res.recognized) {
          expect(s.faqs.length).toBeLessThanOrEqual(MAX_FAQS);
          expect(s.faqs).toEqual(res.faqs.slice(0, MAX_FAQS));
        }
      }),
    );
  });
});
