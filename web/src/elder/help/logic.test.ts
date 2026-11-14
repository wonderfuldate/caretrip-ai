// 求助流程页面规则的单元测试（任务 10.4；需求 16.1～16.6）。
import { describe, expect, it } from 'vitest';
import type { HelpCard, HelpCardResponse, HelpPresetButton, HelpReplyResponse } from '../../../../shared/types';
import { ApiError } from '../../common/api';
import { RecorderError } from '../../common/recorder';
import {
  cardLines,
  cardSpeech,
  HELP_SPEECH_PREFIX,
  isAccidentalHold,
  isConflict,
  isRecordingBlocked,
  MAX_REPLY_CHARS,
  MIN_HOLD_MS,
  operatorHintOf,
  recognizedQuery,
  replySpeech,
  settleWithin,
  showMandarin,
  speechOfStep,
  staffNoteOf,
  stepAfterCard,
  stepAfterCardError,
  stepAfterReply,
  typedReplyText,
} from './logic';

const PRESETS: HelpPresetButton[] = [
  { id: 'rail-gate', label: '揾检票口', labelMandarin: '找检票口' },
  { id: 'toilet', label: '揾洗手间', labelMandarin: '找卫生间' },
  { id: 'rail-exit', label: '揾出口', labelMandarin: '找出口' },
  { id: 'rail-pickup', label: '揾接站嘅人', labelMandarin: '找接站的人' },
];

const CARD: HelpCard = {
  id: 'help-12',
  at: '2026-10-28T13:40:00+08:00',
  source: 'preset',
  presetId: 'rail-pickup',
  label: '找接站的人',
  text: '您好，我们只会讲粤语，听不太懂普通话。接我们的张师傅在北广场等我们，请问怎么走过去？谢谢！',
  need: '接我们的张师傅在北广场等我们，请问怎么走过去？',
  dialectName: '粤语',
  dialectNote: '老人只会讲粤语。请按住下面的按钮说普通话，手机会翻译成粤语读给他们听。',
  elderDialect: '求助卡写好咗，将手机俾工作人员睇。',
  elderAudioUrl: '/media/tts/card.mp3',
};

const apiError = (status: number) => new ApiError('出错了', { status, kind: 'http', method: 'POST', path: '/api/help/card' });

describe('求助卡接口的结果', () => {
  it('生成了求助卡：进入求助卡页', () => {
    const res: HelpCardResponse = { ok: true, recognized: true, card: CARD, elderDialect: CARD.elderDialect, ms: 12 };
    expect(stepAfterCard(res, 1)).toEqual({ kind: 'card', card: CARD });
  });

  it('没听清长辈说的话：回到选择页，带方言提示和服务端给的 4 个按钮', () => {
    const res: HelpCardResponse = {
      ok: true,
      recognized: false,
      reason: 'empty',
      retryDialect: '我冇听清楚，唔该再讲一次。或者点下面嘅按钮。',
      retryMandarin: '我没听清楚，请再说一次。也可以点下面的按钮。',
      retryAudioUrl: '/media/tts/retry.mp3',
      presets: PRESETS,
      ms: 5,
    };
    const step = stepAfterCard(res, 3);
    expect(step).toEqual({
      kind: 'choose',
      presets: PRESETS,
      retry: { dialect: res.retryDialect, mandarin: res.retryMandarin, audioUrl: '/media/tts/retry.mp3', seq: 3 },
    });
    // 每次没听清都用新的标识，重新播报
    expect(speechOfStep(step, 'yue')).toEqual({
      url: '/media/tts/retry.mp3',
      text: res.retryDialect,
      lang: 'yue',
      key: `${HELP_SPEECH_PREFIX}retry:3`,
    });
  });

  it('出错：409 显示还没有收到行程卡，其他错误回到选择页提示再点一次', () => {
    expect(stepAfterCardError(apiError(409), PRESETS)).toEqual({ kind: 'noTrip' });
    expect(stepAfterCardError(apiError(502), PRESETS)).toEqual({ kind: 'choose', presets: PRESETS, failed: true });
    expect(stepAfterCardError(new Error('network'), PRESETS)).toEqual({ kind: 'choose', presets: PRESETS, failed: true });
    expect(isConflict(apiError(409))).toBe(true);
    expect(isConflict(apiError(404))).toBe(false);
    expect(isConflict(undefined)).toBe(false);
  });
});

describe('工作人员回答的结果', () => {
  it('翻译好了：进入回答页，自动播放方言语音', () => {
    const res: HelpReplyResponse = {
      ok: true,
      recognized: true,
      cardId: CARD.id,
      reply: {
        id: 'hr-13-1',
        at: '2026-10-28T13:41:00+08:00',
        heard: '往前走到电梯坐到负二层',
        mandarin: '往前走到电梯，坐到负二层。',
        dialect: '向前行到𨋢，搭落负二楼。',
        audioUrl: '/media/tts/reply.mp3',
        typed: false,
        translated: true,
      },
      mandarin: '往前走到电梯，坐到负二层。',
      dialect: '向前行到𨋢，搭落负二楼。',
      audioUrl: '/media/tts/reply.mp3',
      ms: 30,
    };
    const step = stepAfterReply(CARD, res);
    expect(step).toEqual({
      kind: 'reply',
      card: CARD,
      reply: { id: 'hr-13-1', dialect: res.dialect, mandarin: res.mandarin, audioUrl: '/media/tts/reply.mp3' },
    });
    expect(speechOfStep(step, 'yue')).toEqual({
      url: '/media/tts/reply.mp3',
      text: res.dialect,
      lang: 'yue',
      key: `${HELP_SPEECH_PREFIX}reply:hr-13-1`,
    });
  });

  it('没听清：留在求助卡页，显示请再说一遍（同时显示文字输入框）', () => {
    const res: HelpReplyResponse = {
      ok: true,
      recognized: false,
      reason: 'asrError',
      retryMandarin: '没听清，请您再说一遍，也可以在下面输入文字',
      allowText: true,
      ms: 3,
    };
    expect(stepAfterReply(CARD, res)).toEqual({ kind: 'card', card: CARD, staffRetry: res.retryMandarin });
  });
});

describe('语音', () => {
  it('求助卡页：有合成语音时播语音，没有时朗读方言文字', () => {
    expect(cardSpeech(CARD, 'yue')).toEqual({
      url: '/media/tts/card.mp3',
      text: CARD.elderDialect,
      lang: 'yue',
      key: `${HELP_SPEECH_PREFIX}card:help-12`,
    });
    const { elderAudioUrl: _omit, ...noAudio } = CARD;
    expect(cardSpeech(noAudio, 'cmn')).toEqual({ text: CARD.elderDialect, lang: 'cmn', key: `${HELP_SPEECH_PREFIX}card:help-12` });
    expect(speechOfStep({ kind: 'card', card: CARD }, 'yue')?.key).toBe(`${HELP_SPEECH_PREFIX}card:help-12`);
  });

  it('回答没有语音时朗读方言文字', () => {
    expect(replySpeech({ id: 'r1', dialect: '行左边', mandarin: '走左边' }, 'yue')).toEqual({
      text: '行左边',
      lang: 'yue',
      key: `${HELP_SPEECH_PREFIX}reply:r1`,
    });
  });

  it('选择页（没有提示时）、等待页没有语音', () => {
    expect(speechOfStep({ kind: 'choose', presets: PRESETS }, 'yue')).toBeUndefined();
    expect(speechOfStep({ kind: 'making', presets: PRESETS }, 'yue')).toBeUndefined();
    expect(speechOfStep({ kind: 'loading' }, 'yue')).toBeUndefined();
  });
});

describe('录音', () => {
  it('不到 0.5 秒当作误触', () => {
    expect(isAccidentalHold(0)).toBe(true);
    expect(isAccidentalHold(MIN_HOLD_MS - 1)).toBe(true);
    expect(isAccidentalHold(MIN_HOLD_MS)).toBe(false);
    expect(isAccidentalHold(3000)).toBe(false);
    expect(isAccidentalHold(Number.NaN)).toBe(true);
  });

  it('不是 https、不支持、没有权限、没有麦克风时隐藏按住说；麦克风被占用等可以再试', () => {
    expect(isRecordingBlocked('insecure')).toBe(true);
    expect(isRecordingBlocked('unsupported')).toBe(true);
    expect(isRecordingBlocked('denied')).toBe(true);
    expect(isRecordingBlocked('no-device')).toBe(true);
    expect(isRecordingBlocked('busy')).toBe(false);
    expect(isRecordingBlocked('failed')).toBe(false);
  });

  it('给演示操作员的小字：非 https 时给出 https 地址', () => {
    expect(operatorHintOf(undefined)).toBeUndefined();
    const insecure = new RecorderError('insecure', '录音需要用 https 打开页面', 'https://10.0.0.2:8443/elder');
    expect(operatorHintOf(insecure)).toBe('请用 https 打开：https://10.0.0.2:8443/elder');
    expect(operatorHintOf(new RecorderError('denied', '没有权限'))).toBe('请在浏览器地址栏允许使用麦克风');
    expect(operatorHintOf(new RecorderError('busy', '被占用'))).toBeUndefined();
  });

  it('浏览器识别的文字作为 ?text= 发送：去掉空白，空的不发，超过上限截断', () => {
    expect(recognizedQuery(undefined, 200)).toBeUndefined();
    expect(recognizedQuery('   ', 200)).toBeUndefined();
    expect(recognizedQuery(' 洗手间喺边度 ', 200)).toEqual({ text: '洗手间喺边度' });
    expect(recognizedQuery('啊'.repeat(250), 200)?.text).toHaveLength(200);
  });

  it('等浏览器识别结果：有文字返回文字，空、出错或超时为 undefined', async () => {
    await expect(settleWithin(Promise.resolve(' 往左走 '), 1000)).resolves.toBe('往左走');
    await expect(settleWithin(Promise.resolve(''), 1000)).resolves.toBeUndefined();
    await expect(settleWithin(Promise.reject(new Error('no')), 1000)).resolves.toBeUndefined();
    await expect(settleWithin(new Promise<string>(() => undefined), 20)).resolves.toBeUndefined();
  });
});

describe('显示', () => {
  it('工作人员输入的回答：空的不发送，超过 300 字截断', () => {
    expect(typedReplyText('')).toBeUndefined();
    expect(typedReplyText('  \n ')).toBeUndefined();
    expect(typedReplyText(' 对 ')).toBe('对');
    expect([...typedReplyText('好'.repeat(400))!]).toHaveLength(MAX_REPLY_CHARS);
  });

  it('求助卡大字一句一行', () => {
    expect(cardLines(CARD)).toEqual([
      '您好，我们只会讲粤语，听不太懂普通话。',
      '接我们的张师傅在北广场等我们，请问怎么走过去？',
      '谢谢！',
    ]);
    expect(cardLines({ text: '请帮帮我们' })).toEqual(['请帮帮我们']);
  });

  it('给工作人员的说明：能录音时用服务端的提示，录不了音时请在下面输入', () => {
    expect(staffNoteOf(CARD, true)).toBe(CARD.dialectNote);
    expect(staffNoteOf(CARD, false)).toBe('老人只会讲粤语。请在下面输入回答，手机会翻译成粤语读给他们听。');
    expect(staffNoteOf({ dialectName: '普通话', dialectNote: '请按住下面的按钮说普通话，手机会读给老人听。' }, false)).toBe(
      '请在下面输入回答，手机会读给老人听。',
    );
  });

  it('普通话原文与方言相同时不重复显示', () => {
    expect(showMandarin({ dialect: '行左边', mandarin: '走左边。' })).toBe(true);
    expect(showMandarin({ dialect: '走左边。', mandarin: ' 走左边。' })).toBe(false);
    expect(showMandarin({ dialect: '行左边', mandarin: '' })).toBe(false);
  });
});
