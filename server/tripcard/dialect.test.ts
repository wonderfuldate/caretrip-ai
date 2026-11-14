// 方言改写和单句播报的单元测试：假网关（不连中转站）、真实 SpeechService 加假合成引擎（缓存写到临时目录）。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DIALECT_BATCH_SIZE,
  DialectCache,
  keepsKeyInfo,
  parseDialectItems,
  rewriteToDialect,
  rewriteToDialectDetailed,
  speakText,
} from './dialect';
import { FakeDialectGateway, fakeSpeech, yue } from './test-dialect-gateway';

function recorder() {
  const warns: string[] = [];
  return { warns, logger: { warn: (m: string) => warns.push(m) } };
}

/** n 条互不相同、带数字和编号的普通话文字 */
const texts = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `第${from + i}条：明天07:40出门，坐G80去北京。`);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'xiaoxing-dialect-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('rewriteToDialect', () => {
  it('粤语：每批 20 条、最多 3 批并发，结果按输入顺序一一对应；相同的文字只改写一次', async () => {
    const unique = texts(130);
    const input = [...unique, unique[0]!, '', unique[5]!];
    const gw = new FakeDialectGateway(undefined, 5);
    const out = await rewriteToDialect(gw, input, 'yue', { logger: recorder().logger });

    expect(out).toEqual(input.map((t) => (t === '' ? '' : yue(t))));
    expect(gw.calls).toHaveLength(7);
    expect(gw.calls.map((c) => c.items.length).sort((a, b) => b - a)).toEqual([20, 20, 20, 20, 20, 20, 10]);
    expect(gw.calls.flatMap((c) => c.items).sort()).toEqual([...unique].sort());
    expect(gw.maxInFlight).toBe(3);

    // 请求：dialect 功能、json_schema 结构化输出、带条数的 JSON 输入、提示词要求简体和保留专有信息
    const first = gw.calls[0]!;
    expect(first.feature).toBe('dialect');
    expect(first.request.textFormat).toMatchObject({ type: 'json_schema', schema: { required: ['items'] } });
    expect(JSON.parse(String(first.request.input))).toEqual({ count: DIALECT_BATCH_SIZE, items: unique.slice(0, 20) });
    expect(first.request.developer).toContain('简体字');
    expect(first.request.developer).toContain('原样保留');
  });

  it('某一批条数不对或输出不是 JSON 时重试一次，重试成功就用重试的结果', async () => {
    const input = texts(25);
    const { warns, logger } = recorder();
    const gw = new FakeDialectGateway((items, attempt) => {
      if (attempt === 1 && items.length === 20) return { items: items.slice(1).map(yue) };
      if (attempt === 1 && items.length === 5) return '不是 JSON';
      return { items: items.map(yue) };
    });
    const out = await rewriteToDialect(gw, input, 'yue', { logger });
    expect(out).toEqual(input.map(yue));
    expect(gw.calls).toHaveLength(4);
    expect(warns).toHaveLength(2);
    expect(warns.join('\n')).toContain('条数不对');
  });

  it('重试仍失败的批次保留普通话原文，不影响其他批，并记日志', async () => {
    const input = texts(45);
    const { warns, logger } = recorder();
    const gw = new FakeDialectGateway((items) => {
      if (items[0] === input[20]) throw new Error('中转站返回 HTTP 502');
      return { items: items.map(yue) };
    });
    const r = await rewriteToDialectDetailed(gw, input, 'yue', { logger });
    expect(r.texts).toEqual([...input.slice(0, 20).map(yue), ...input.slice(20, 40), ...input.slice(40).map(yue)]);
    expect(r.rewritten.filter(Boolean)).toHaveLength(25);
    expect(r).toMatchObject({ unique: 45, batches: 3, failedBatches: 1 });
    expect(gw.calls.filter((c) => c.items[0] === input[20])).toHaveLength(2);
    expect(warns.some((w) => w.includes('保留普通话原文'))).toBe(true);
  });

  it('改写改动了时间、车次等数字或编号时，这一条保留原文', async () => {
    const input = ['明天07:40出门，坐G80去北京。', '座位是 2 车 6C、6D。'];
    const gw = new FakeDialectGateway(() => ({ items: ['听日七点四十出门，坐G80去北京。', '位喺 2 车 6C、6D。'] }));
    const r = await rewriteToDialectDetailed(gw, input, 'yue', { logger: recorder().logger });
    expect(r.texts).toEqual([input[0], '位喺 2 车 6C、6D。']);
    expect(r.keyInfoChanged).toBe(1);
  });

  it('不是粤语时原样返回，不调用模型', async () => {
    const gw = new FakeDialectGateway();
    const input = texts(3);
    expect(await rewriteToDialect(gw, input, 'cmn')).toEqual(input);
    expect(await rewriteToDialect(gw, input, '潮汕话')).toEqual(input);
    expect(gw.calls).toHaveLength(0);
    // 直接填写的“粤语”也按粤语处理
    expect(await rewriteToDialect(gw, input.slice(0, 1), '粤语')).toEqual([yue(input[0]!)]);
  });

  it('取消时以错误结束', async () => {
    const gw = new FakeDialectGateway();
    gw.gate = new Promise(() => {});
    const controller = new AbortController();
    const p = rewriteToDialect(gw, texts(3), 'yue', { signal: controller.signal });
    controller.abort();
    await expect(p).rejects.toThrow('取消');
  });
});

describe('改写缓存', () => {
  it('改写成功的条目写入缓存文件，之后直接命中、不再请求模型；失败的批次不缓存；提示词版本不同的缓存作废', async () => {
    const file = join(dir, 'dialect-cache.json');
    const input = texts(25);
    const gw = new FakeDialectGateway((items) => {
      if (items.length === 5) throw new Error('失败');
      return { items: items.map(yue) };
    });
    await rewriteToDialect(gw, input, 'yue', { cache: new DialectCache(file), logger: recorder().logger });
    expect(gw.calls).toHaveLength(3);

    // 新实例从文件读取：前 20 条命中缓存，失败的 5 条重新请求
    const cache = new DialectCache(file);
    expect(cache.size).toBe(20);
    const gw2 = new FakeDialectGateway();
    const r = await rewriteToDialectDetailed(gw2, input, 'yue', { cache, logger: recorder().logger });
    expect(r.texts).toEqual(input.map(yue));
    expect(r.cached).toBe(20);
    expect(gw2.calls.map((c) => c.items)).toEqual([input.slice(20)]);

    writeFileSync(file, JSON.stringify({ version: 'old', entries: { yue: { [input[0]!]: '旧的' } } }));
    expect(new DialectCache(file).size).toBe(0);
  });
});

describe('parseDialectItems 与 keepsKeyInfo', () => {
  it('条数不对、有空条目或缺少 items 时抛出', () => {
    expect(parseDialectItems('{"items":[" a ","b"]}', 2)).toEqual(['a', 'b']);
    expect(() => parseDialectItems('{"items":["a"]}', 2)).toThrow('条数不对');
    expect(() => parseDialectItems('{"items":["a",""]}', 2)).toThrow('为空');
    expect(() => parseDialectItems('{"text":"a"}', 1)).toThrow('items');
  });

  it('时间、车次、座位、电话和日期的数字都要保留', () => {
    expect(keepsKeyInfo('10月28日07:40坐G80，2 车 6C，电话13800000001', '10月28号07:40坐G80，2 车 6C，电话13800000001')).toBe(true);
    expect(keepsKeyInfo('07:40出门', '07：40出门')).toBe(true);
    expect(keepsKeyInfo('坐G80', '坐G8O')).toBe(false);
    expect(keepsKeyInfo('再过 1 小时出门', '再过一个钟出门')).toBe(false);
  });
});

describe('speakText', () => {
  it('单句改写成粤语并用粤语声音合成，返回方言文字和语音地址', async () => {
    const gw = new FakeDialectGateway();
    const tts = fakeSpeech(undefined, dir);
    const r = await speakText({ gateway: gw, speech: tts.speech, logger: recorder().logger }, ' 到站了，慢慢下车。 ', 'yue');
    expect(r.dialectText).toBe(yue('到站了，慢慢下车。'));
    expect(r.audioUrl).toMatch(/^\/media\/tts\/[0-9a-f]{40}\.mp3$/);
    expect(tts.calls).toEqual([{ text: yue('到站了，慢慢下车。'), voice: 'zh-HK-HiuGaaiNeural' }]);
  });

  it('合成失败时没有 audioUrl、不抛出；改写失败时保留原文', async () => {
    const gw = new FakeDialectGateway(() => {
      throw new Error('中转站超时');
    });
    const tts = fakeSpeech(async () => {
      throw new Error('微软语音连不上');
    }, dir);
    const { warns, logger } = recorder();
    const r = await speakText({ gateway: gw, speech: tts.speech, logger }, '到站了。', 'yue');
    expect(r).toEqual({ dialectText: '到站了。' });
    expect(warns.some((w) => w.includes('微软语音连不上'))).toBe(true);
  });

  it('讲普通话的长辈：不改写，用普通话声音', async () => {
    const gw = new FakeDialectGateway();
    const tts = fakeSpeech(undefined, dir);
    const r = await speakText({ gateway: gw, speech: tts.speech }, '到站了。', 'cmn');
    expect(r.dialectText).toBe('到站了。');
    expect(r.audioUrl).toBeDefined();
    expect(gw.calls).toHaveLength(0);
    expect(tts.calls[0]!.voice).toBe('zh-CN-XiaoxiaoNeural');
  });
});
