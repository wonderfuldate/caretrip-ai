import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeWav } from '../../shared/wav';
import { rateToMultiplier, SpeechService, ttsCacheKey, type SpeechCallRecord } from './index';
import { cleanSenseVoiceText, parseSenseVoiceLang, SenseVoiceRecognizer, SpeechModelMissingError, stripSenseVoiceTag } from './sensevoice';
import { getByPath } from './custom-http';

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'xiaoxing-speech-'));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const EDGE = { provider: 'edge' as const, voices: { yue: 'zh-HK-HiuGaaiNeural', cmn: 'zh-CN-XiaoxiaoNeural' }, rate: '-20%' };

describe('缓存键', () => {
  it('是“声音 + 语速 + 文字”的 SHA-1', () => {
    const key = ttsCacheKey('zh-HK-HiuGaaiNeural', '-20%', '听朝九点出门');
    expect(key).toBe(createHash('sha1').update('zh-HK-HiuGaaiNeural\n-20%\n听朝九点出门', 'utf8').digest('hex'));
    expect(key).toMatch(/^[0-9a-f]{40}$/);
  });

  it('声音、语速或文字任一不同，键都不同', () => {
    const base = ttsCacheKey('v', '-20%', 't');
    expect(ttsCacheKey('v2', '-20%', 't')).not.toBe(base);
    expect(ttsCacheKey('v', '+0%', 't')).not.toBe(base);
    expect(ttsCacheKey('v', '-20%', 't2')).not.toBe(base);
    // 分隔符避免拼接歧义
    expect(ttsCacheKey('ab', 'c', 'd')).not.toBe(ttsCacheKey('a', 'bc', 'd'));
  });
});

describe('rateToMultiplier', () => {
  it('把百分比语速换成浏览器 rate', () => {
    expect(rateToMultiplier('-20%')).toBe(0.8);
    expect(rateToMultiplier('+0%')).toBe(1);
    expect(rateToMultiplier('+50%')).toBe(1.5);
    expect(rateToMultiplier('bad')).toBe(1);
    expect(rateToMultiplier(undefined)).toBe(1);
  });
});

describe('SpeechService.synthesize', () => {
  it('合成后写入 tts-cache，再次请求直接命中缓存', async () => {
    const calls: string[] = [];
    const records: SpeechCallRecord[] = [];
    const svc = new SpeechService({
      rootDir: dataDir,
      dataDir,
      tts: EDGE,
      ttsEngine: async (text, voice, rate) => {
        calls.push(`${voice}|${rate}|${text}`);
        return new Uint8Array([0xff, 0xf3, 1, 2]);
      },
      onCall: (r) => records.push(r),
    });

    const first = await svc.synthesize('  听朝九点出门  ', 'yue');
    if (first.handledByBrowser) throw new Error('不应走浏览器');
    const hash = ttsCacheKey('zh-HK-HiuGaaiNeural', '-20%', '听朝九点出门');
    expect(first.hash).toBe(hash);
    expect(first.url).toBe(`/media/tts/${hash}.mp3`);
    expect(first.file).toBe(join(dataDir, 'tts-cache', `${hash}.mp3`));
    expect(first.cached).toBe(false);
    expect(Array.from(readFileSync(first.file))).toEqual([0xff, 0xf3, 1, 2]);
    expect(calls).toEqual(['zh-HK-HiuGaaiNeural|-20%|听朝九点出门']);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ feature: 'tts', provider: 'edge', model: 'zh-HK-HiuGaaiNeural', ok: true });

    const second = await svc.synthesize('听朝九点出门', 'yue');
    expect(second).toMatchObject({ cached: true, url: first.url });
    expect(calls).toHaveLength(1);

    // 普通话用另一个声音，缓存键不同
    const cmn = await svc.synthesize('听朝九点出门', 'cmn');
    expect(cmn.handledByBrowser === false && cmn.hash).not.toBe(hash);
    expect(calls).toHaveLength(2);
  });

  it('同一段文字并发请求只合成一次', async () => {
    let count = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const svc = new SpeechService({
      rootDir: dataDir,
      dataDir,
      tts: EDGE,
      ttsEngine: async () => {
        count += 1;
        await gate;
        return new Uint8Array([1]);
      },
    });
    const pending = [svc.synthesize('您好', 'cmn'), svc.synthesize('您好', 'cmn'), svc.synthesize(' 您好', 'cmn')];
    release();
    const results = await Promise.all(pending);
    expect(count).toBe(1);
    expect(new Set(results.map((r) => (r.handledByBrowser ? '' : r.file))).size).toBe(1);
  });

  it('合成失败不写缓存，之后可以重试', async () => {
    let fail = true;
    const records: SpeechCallRecord[] = [];
    const svc = new SpeechService({
      rootDir: dataDir,
      dataDir,
      tts: EDGE,
      ttsEngine: async () => {
        if (fail) throw new Error('HTTP 403');
        return new Uint8Array([9]);
      },
      onCall: (r) => records.push(r),
    });
    await expect(svc.synthesize('再试一次', 'yue')).rejects.toThrow('HTTP 403');
    expect(records[0]).toMatchObject({ ok: false, error: 'HTTP 403' });
    fail = false;
    const r = await svc.synthesize('再试一次', 'yue');
    expect(r.handledByBrowser === false && existsSync(r.file)).toBe(true);
  });

  it('空文字直接报错', async () => {
    const svc = new SpeechService({ rootDir: dataDir, dataDir, tts: EDGE, ttsEngine: async () => new Uint8Array([1]) });
    await expect(svc.synthesize('   ', 'yue')).rejects.toThrow(/为空/);
  });

  it('browser 提供方返回标记，由前端用 speechSynthesis 朗读', async () => {
    const svc = new SpeechService({ rootDir: dataDir, dataDir, tts: { provider: 'browser', rate: '-20%' } });
    expect(await svc.synthesize('知道了', 'yue')).toEqual({
      provider: 'browser',
      handledByBrowser: true,
      text: '知道了',
      lang: 'zh-HK',
      rate: 0.8,
      cached: false,
      ms: 0,
    });
  });
});

describe('SpeechService.synthesizeMany', () => {
  it('按顺序逐条合成，单条失败不影响其他条', async () => {
    const order: string[] = [];
    const svc = new SpeechService({
      rootDir: dataDir,
      dataDir,
      tts: EDGE,
      ttsEngine: async (text) => {
        order.push(text);
        if (text === '坏') throw new Error('合成失败');
        return new Uint8Array([1]);
      },
      logger: { warn: () => undefined },
    });
    const results = await svc.synthesizeMany([
      { text: '一', dialect: 'yue' },
      { text: '坏', dialect: 'yue' },
      { text: '三', dialect: 'cmn' },
    ]);
    expect(order).toEqual(['一', '坏', '三']);
    expect(results.map((r) => r.ok)).toEqual([true, false, true]);
    expect(results[1]).toMatchObject({ ok: false, text: '坏', error: '合成失败' });
  });
});

describe('SpeechService.transcribe', () => {
  it('把 WAV 字节交给识别引擎并记录耗时', async () => {
    const wav = encodeWav(new Int16Array(16000), 16000);
    const records: SpeechCallRecord[] = [];
    const svc = new SpeechService({
      rootDir: dataDir,
      dataDir,
      asr: { provider: 'sensevoice' },
      asrEngine: async (bytes, hint) => {
        expect(bytes).toBe(wav);
        return { text: `识别结果${hint ?? ''}`, lang: 'yue' };
      },
      onCall: (r) => records.push(r),
    });
    const r = await svc.transcribe(wav, { hint: 'yue' });
    expect(r).toMatchObject({ provider: 'sensevoice', handledByBrowser: false, text: '识别结果yue', lang: 'yue' });
    expect(records[0]).toMatchObject({ feature: 'asr', ok: true });
  });

  it('browser 提供方返回标记，由前端用 webkitSpeechRecognition 识别', async () => {
    const svc = new SpeechService({ rootDir: dataDir, dataDir, asr: { provider: 'browser' } });
    expect(await svc.transcribe(new Uint8Array(), { hint: 'yue' })).toEqual({
      provider: 'browser',
      handledByBrowser: true,
      text: '',
      lang: 'yue',
      ms: 0,
      recognitionLang: 'yue-Hant-HK',
    });
  });

  it('模型不存在时提示先下载', async () => {
    const svc = new SpeechService({ rootDir: dataDir, dataDir, asr: { provider: 'sensevoice', options: { modelDir: join(dataDir, 'none') } } });
    await expect(svc.transcribe(encodeWav(new Int16Array(16000), 16000))).rejects.toThrow(/npm run models/);
  });

  it('不足 0.1 秒的录音直接返回空文字，不加载模型', async () => {
    const svc = new SpeechService({ rootDir: dataDir, dataDir, asr: { provider: 'sensevoice', options: { modelDir: join(dataDir, 'none') } } });
    const r = await svc.transcribe(encodeWav(new Int16Array(800), 16000));
    expect(r).toMatchObject({ text: '', handledByBrowser: false });
  });
});

describe('ttsFileForUrl', () => {
  it('只接受 40 位十六进制哈希的 mp3 地址', () => {
    const svc = new SpeechService({ rootDir: dataDir, dataDir, tts: EDGE, ttsEngine: async () => new Uint8Array([1]) });
    const hash = 'a'.repeat(40);
    expect(svc.ttsFileForUrl(`/media/tts/${hash}.mp3`)).toBe(join(dataDir, 'tts-cache', `${hash}.mp3`));
    expect(svc.ttsFileForUrl('/media/tts/../state.json')).toBeUndefined();
    expect(svc.ttsFileForUrl(`/media/tts/${hash}.wav`)).toBeUndefined();
  });
});

describe('SenseVoice 结果解析', () => {
  it('去掉语言和情绪标记', () => {
    expect(stripSenseVoiceTag('<|NEUTRAL|>')).toBe('NEUTRAL');
    expect(parseSenseVoiceLang('<|yue|>')).toBe('yue');
    expect(parseSenseVoiceLang('<|zh|>')).toBe('zh');
    expect(parseSenseVoiceLang('<|EN|>')).toBe('en');
    expect(parseSenseVoiceLang('<|nospeech|>')).toBe('');
    expect(parseSenseVoiceLang(undefined)).toBe('');
  });

  it('清理文字里残留的标记和空白', () => {
    expect(cleanSenseVoiceText('<|yue|><|NEUTRAL|>  我哋几点出门  ')).toBe('我哋几点出门');
    expect(cleanSenseVoiceText(undefined)).toBe('');
  });

  it('缺少模型文件时抛出 SpeechModelMissingError', async () => {
    const r = new SenseVoiceRecognizer({ modelDir: join(dataDir, 'missing') });
    expect(r.modelReady()).toBe(false);
    await expect(r.load()).rejects.toBeInstanceOf(SpeechModelMissingError);
  });
});

describe('custom-http', () => {
  it('getByPath 按路径取值', () => {
    expect(getByPath({ a: { b: { c: 'x' } } }, 'a.b.c')).toBe('x');
    expect(getByPath({ a: 1 }, 'a.b')).toBeUndefined();
  });
});
