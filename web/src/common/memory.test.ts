import { describe, expect, it } from 'vitest';
import type { DemoState, MemoryReel, MemoryScene } from '../../../shared/types';
import {
  addSeen,
  captionOf,
  kenBurnsAt,
  kenBurnsOf,
  MEMORY_AUDIO_GRACE_MS,
  MEMORY_SPEECH_PREFIX,
  memoryCardViewOf,
  memoryFileNameOf,
  memorySpeechOf,
  pickWebmMime,
  pushedMemoryOf,
  shouldAdvance,
  wrapText,
} from './memory';

const scene = (o: Partial<MemoryScene> = {}): MemoryScene => ({
  date: '2026-10-29',
  dateLabel: '10月29日',
  place: '故宫博物院',
  photoUrl: '/memory-photos/palace-supreme-harmony.jpg',
  caption: '10月29日，故宫博物院',
  dialect: '终于嚟到故宫喇',
  mandarin: '终于来到故宫啦',
  audioUrl: '/media/tts/a.mp3',
  durationMs: 5000,
  ...o,
});

const reel = (o: Partial<MemoryReel> = {}): MemoryReel => ({
  id: 'memory-1',
  status: 'ready',
  createdAt: '2026-11-01T19:00:00+08:00',
  orderId: 'TC1',
  title: '爸妈北京之旅',
  scenes: [scene(), scene({ audioUrl: undefined })],
  totalMs: 30_000,
  ...o,
});

const card = { orderId: 'TC1', tripEnded: true } as DemoState['tripCard'];

describe('播放', () => {
  it('子女端普通话字幕，长辈端方言字幕', () => {
    expect(captionOf(scene(), 'child')).toBe('终于来到故宫啦');
    expect(captionOf(scene(), 'elder')).toBe('终于嚟到故宫喇');
  });

  it('旁白带 memory: 前缀的 key；没有语音时只有文字（浏览器朗读）', () => {
    expect(memorySpeechOf(reel(), 0, scene(), 'yue')).toEqual({ url: '/media/tts/a.mp3', text: '终于嚟到故宫喇', lang: 'yue', key: `${MEMORY_SPEECH_PREFIX}memory-1:0` });
    const s = memorySpeechOf(reel(), 1, scene({ audioUrl: undefined }), 'yue');
    expect(s.url).toBeUndefined();
    expect(s.text).toBe('终于嚟到故宫喇');
  });

  it('停留满时长且语音播完才切换；语音迟迟不结束时最多再等一会儿', () => {
    expect(shouldAdvance(4000, 5000, true)).toBe(false);
    expect(shouldAdvance(5000, 5000, true)).toBe(true);
    expect(shouldAdvance(6000, 5000, false)).toBe(false);
    expect(shouldAdvance(5000 + MEMORY_AUDIO_GRACE_MS, 5000, false)).toBe(true);
  });

  it('Ken Burns 奇偶交替推近拉远，进度夹在 0～1', () => {
    const a = kenBurnsOf(0);
    const b = kenBurnsOf(1);
    expect(a.to.scale).toBeGreaterThan(a.from.scale);
    expect(b.to.scale).toBeLessThan(b.from.scale);
    expect(kenBurnsAt(a, -1)).toEqual(a.from);
    expect(kenBurnsAt(a, 2)).toEqual(a.to);
  });
});

describe('子女端卡片', () => {
  it('没有行程卡不能生成；有行程卡时可以生成', () => {
    expect(memoryCardViewOf({})).toMatchObject({ kind: 'none', canGenerate: false });
    expect(memoryCardViewOf({ tripCard: card })).toMatchObject({ kind: 'none', canGenerate: true });
  });

  it('生成中显示进度；ready 显示秒数；failed 显示原因', () => {
    expect(memoryCardViewOf({ tripCard: card, memory: reel({ status: 'generating', scenes: [], progress: { stage: 'script', done: 0, total: 6 } }) })).toEqual({
      kind: 'generating',
      text: '正在写旁白…',
    });
    expect(memoryCardViewOf({ tripCard: card, memory: reel({ status: 'generating', scenes: [], progress: { stage: 'voice', done: 2, total: 6 } }) })).toMatchObject({
      text: '正在配音 2/6…',
    });
    expect(memoryCardViewOf({ tripCard: card, memory: reel({ totalMs: 51_200 }) })).toMatchObject({ kind: 'ready', seconds: 51 });
    expect(memoryCardViewOf({ tripCard: card, memory: reel({ status: 'failed', error: '没有照片' }) })).toEqual({ kind: 'failed', error: '没有照片' });
  });

  it('下载文件名和 webm 格式选择', () => {
    expect(memoryFileNameOf(reel())).toBe('孝行回忆-爸妈北京之旅.webm');
    expect(pickWebmMime((m) => m === 'video/webm;codecs=vp8,opus')).toBe('video/webm;codecs=vp8,opus');
    expect(pickWebmMime(() => false)).toBeUndefined();
  });

  it('字幕折行，超出行数时截断', () => {
    expect(wrapText('一二三四五', 3, (s) => s.length)).toEqual(['一二三', '四五']);
    expect(wrapText('一二三四五六七', 3, (s) => s.length, 2)).toEqual(['一二三', '四五…']);
  });
});

describe('长辈端弹出', () => {
  it('ready、属于当前行程卡、没看过才弹出', () => {
    expect(pushedMemoryOf({ tripCard: card, memory: reel() }, new Set())).toBeDefined();
    expect(pushedMemoryOf({ tripCard: card, memory: reel() }, new Set(['memory-1']))).toBeUndefined();
    expect(pushedMemoryOf({ tripCard: card, memory: reel({ status: 'generating' }) }, new Set())).toBeUndefined();
    expect(pushedMemoryOf({ tripCard: card, memory: reel({ orderId: 'TC2' }) }, new Set())).toBeUndefined();
    expect(pushedMemoryOf(undefined, new Set())).toBeUndefined();
  });

  it('看过的 id 去重，只留最近 20 个', () => {
    expect(addSeen(['a', 'b'], 'a')).toEqual(['b', 'a']);
    expect(addSeen(Array.from({ length: 20 }, (_, i) => `m${i}`), 'x')).toHaveLength(20);
  });
});
