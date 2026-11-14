import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  browserRecognize,
  BrowserSpeechEngine,
  SPEECH_START_TIMEOUT_MS,
  estimateSpeechMs,
  pickVoice,
  startBrowserRecognition,
  type SpeechRecognitionLike,
} from './browserSpeech';

describe('pickVoice', () => {
  const voices = [
    { name: 'Google 普通话', lang: 'zh-CN', localService: false },
    { name: 'Microsoft Huihui', lang: 'zh-CN', localService: true },
    { name: 'Google 粤語', lang: 'zh-HK', localService: false },
    { name: 'Sin-ji', lang: 'yue_HK', localService: true },
    { name: 'Mei-Jia', lang: 'zh-TW', localService: true },
  ];

  it('完全匹配语言代码，本地声音优先', () => {
    expect(pickVoice(voices, 'zh-CN')?.name).toBe('Microsoft Huihui');
    expect(pickVoice(voices, 'zh-HK')?.name).toBe('Google 粤語');
  });

  it('没有完全匹配时按备选语言代码找', () => {
    const noHk = voices.filter((v) => v.lang !== 'zh-HK');
    expect(pickVoice(noHk, 'zh-HK')?.name).toBe('Sin-ji');
    const onlyTw = voices.filter((v) => v.lang === 'zh-TW');
    expect(pickVoice(onlyTw, 'zh-CN')?.name).toBe('Mei-Jia');
    // 粤语不退到台湾国语
    expect(pickVoice(onlyTw, 'zh-HK')).toBeUndefined();
    expect(pickVoice([], 'zh-CN')).toBeUndefined();
  });
});

describe('estimateSpeechMs', () => {
  it('按字数和语速估算，带 3 秒余量', () => {
    expect(estimateSpeechMs('')).toBe(3000);
    expect(estimateSpeechMs('听朝九点出门', 1)).toBe(6 * 300 + 3000);
    expect(estimateSpeechMs('听朝九点出门', 0.8)).toBe(Math.round((6 * 300) / 0.8) + 3000);
    expect(estimateSpeechMs('a b', 0)).toBe(2 * 300 + 3000);
  });
});

/** 假的 webkitSpeechRecognition：测试里手动触发结果和结束 */
class FakeRecognition implements SpeechRecognitionLike {
  static last: FakeRecognition | undefined;
  lang = '';
  continuous = false;
  interimResults = false;
  maxAlternatives = 0;
  onresult: SpeechRecognitionLike['onresult'] = null;
  onerror: SpeechRecognitionLike['onerror'] = null;
  onend: SpeechRecognitionLike['onend'] = null;
  started = false;
  stopped = false;
  constructor() {
    FakeRecognition.last = this;
  }
  start() {
    this.started = true;
  }
  stop() {
    this.stopped = true;
    this.onend?.();
  }
  abort() {
    this.onerror?.({ error: 'aborted' });
    this.onend?.();
  }
  emit(results: { text: string; final: boolean }[], resultIndex = 0) {
    const list = results.map((r) => Object.assign([{ transcript: r.text }], { isFinal: r.final }));
    this.onresult?.({ resultIndex, results: list });
  }
}

describe('startBrowserRecognition', () => {
  it('浏览器不支持时返回 undefined', async () => {
    expect(startBrowserRecognition('yue')).toBeUndefined();
    await expect(browserRecognize('yue')).resolves.toBeUndefined();
  });

  it('粤语用 yue-Hant-HK，按住说话时一直听到 stop()，结果合并最终文字和未定文字', async () => {
    const session = startBrowserRecognition('yue', { ctor: FakeRecognition })!;
    const rec = FakeRecognition.last!;
    expect(rec).toMatchObject({ lang: 'yue-Hant-HK', continuous: true, interimResults: true, started: true });
    rec.emit([{ text: '我哋', final: true }, { text: '几点', final: false }]);
    rec.emit([{ text: '我哋', final: true }, { text: '几点出门', final: true }]);
    session.stop();
    await expect(session.result).resolves.toBe('我哋几点出门');
  });

  it('普通话用 zh-CN；没听到声音时结果为空字符串', async () => {
    const session = startBrowserRecognition('cmn', { ctor: FakeRecognition })!;
    const rec = FakeRecognition.last!;
    expect(rec.lang).toBe('zh-CN');
    rec.onerror?.({ error: 'no-speech' });
    rec.onend?.();
    await expect(session.result).resolves.toBe('');
  });

  it('没有麦克风权限时抛出 denied', async () => {
    const session = startBrowserRecognition('yue', { ctor: FakeRecognition })!;
    const rec = FakeRecognition.last!;
    rec.onerror?.({ error: 'not-allowed' });
    rec.onend?.();
    await expect(session.result).rejects.toMatchObject({ name: 'RecorderError', code: 'denied' });
  });

  it('abort() 放弃本次识别，结果为空', async () => {
    const session = startBrowserRecognition('yue', { ctor: FakeRecognition })!;
    FakeRecognition.last!.emit([{ text: '唔该', final: true }]);
    session.abort();
    await expect(session.result).resolves.toBe('');
  });

  it('browserRecognize 说完一句自动结束', async () => {
    const p = browserRecognize('cmn', { ctor: FakeRecognition });
    const rec = FakeRecognition.last!;
    expect(rec.continuous).toBe(false);
    rec.emit([{ text: '检票口在哪里', final: true }]);
    rec.onend?.();
    await expect(p).resolves.toBe('检票口在哪里');
  });
});

class FakeUtterance {
  lang = '';
  rate = 1;
  volume = 1;
  voice: unknown;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  constructor(readonly text: string) {}
}

function setupSynthesis() {
  vi.useFakeTimers();
  const utterances: FakeUtterance[] = [];
  const synth = {
    paused: false,
    getVoices: () => [],
    speak: vi.fn((u: FakeUtterance) => { utterances.push(u); }),
    cancel: vi.fn(),
    pause: vi.fn(() => { synth.paused = true; }),
    resume: vi.fn(() => { synth.paused = false; }),
  };
  vi.stubGlobal('window', { speechSynthesis: synth });
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
  return { engine: new BrowserSpeechEngine(), synth, utterances };
}

const speechOptions = { rate: 0.8, volume: 1 };

describe('BrowserSpeechEngine real start and pause', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('没有 onstart 的静默调用只能进入解锁/失败，不能按估算时间伪造 ended', async () => {
    const { engine, synth } = setupSynthesis();
    const first = engine.speak('你好', 'yue', speechOptions);
    await vi.advanceTimersByTimeAsync(SPEECH_START_TIMEOUT_MS);
    await expect(first).resolves.toBe('blocked');
    expect(synth.cancel).toHaveBeenCalled();
    engine.unlock();
    const retry = engine.speak('你好', 'yue', speechOptions);
    await vi.advanceTimersByTimeAsync(SPEECH_START_TIMEOUT_MS);
    await expect(retry).resolves.toBe('error');
  });

  it('只有真实开始和结束才能成功；开始前直接 onend 也是失败', async () => {
    const { engine, utterances } = setupSynthesis();
    const silent = engine.speak('你好', 'cmn', speechOptions);
    utterances.at(-1)!.onend?.();
    await expect(silent).resolves.toBe('error');
    const audible = engine.speak('你好', 'cmn', speechOptions);
    const u = utterances.at(-1)!;
    u.onstart?.();
    expect(engine.started).toBe(true);
    u.onend?.();
    await expect(audible).resolves.toBe('ended');
  });

  it('启动前暂停冻结剩余启动时长，继续仍使用同一个 utterance', async () => {
    const { engine, utterances, synth } = setupSynthesis();
    let settled = false;
    const result = engine.speak('带好身份证', 'cmn', speechOptions).then((r) => { settled = true; return r; });
    await vi.advanceTimersByTimeAsync(1000);
    engine.pause();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
    engine.resume();
    expect(synth.speak).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SPEECH_START_TIMEOUT_MS - 1001);
    expect(settled).toBe(false);
    utterances[0]!.onstart?.();
    utterances[0]!.onend?.();
    await expect(result).resolves.toBe('ended');
  });

  it('真实开始后的暂停冻结结束 watchdog；继续后只等待剩余时长，超时是失败', async () => {
    const { engine, utterances, synth } = setupSynthesis();
    let settled = false;
    const text = '听朝九点出门';
    const result = engine.speak(text, 'yue', speechOptions).then((r) => { settled = true; return r; });
    utterances[0]!.onstart?.();
    await vi.advanceTimersByTimeAsync(1000);
    engine.pause();
    expect(synth.paused).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
    engine.resume();
    expect(synth.paused).toBe(false);
    await vi.advanceTimersByTimeAsync(estimateSpeechMs(text) - 1001);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe('error');
  });

  it('取消暂停的朗读清理系统 paused 和所有旧计时器，新段落正常播完', async () => {
    const { engine, utterances, synth } = setupSynthesis();
    const first = engine.speak('旧段落', 'cmn', speechOptions);
    utterances[0]!.onstart?.();
    engine.pause();
    engine.cancel();
    await expect(first).resolves.toBe('stopped');
    expect(synth.paused).toBe(false);
    expect(utterances[0]!.onend).toBeNull();
    const next = engine.speak('新的行程安排', 'cmn', speechOptions);
    utterances[1]!.onstart?.();
    utterances[1]!.onend?.();
    await expect(next).resolves.toBe('ended');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('恢复失败结束原 Promise，暂停后才迟到的 onstart 会再次暂停原生引擎', async () => {
    const { engine, utterances, synth } = setupSynthesis();
    const result = engine.speak('出门', 'cmn', speechOptions);
    engine.pause();
    utterances[0]!.onstart?.();
    expect(synth.pause).toHaveBeenCalledTimes(2);
    synth.resume.mockImplementation(() => { throw new Error('resume failed'); });
    engine.resume();
    await expect(result).resolves.toBe('error');
  });
});
