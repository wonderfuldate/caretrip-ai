// 回忆短片（任务 13.2）的测试：演示数据编译的行程卡（demoQaState）、server/data/memory 的预置照片、
// 假的模型网关、真实 SpeechService 配假的合成引擎（不访问微软语音）。
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { DemoState } from '../../shared/types';
import type { ModelGateway } from '../ai';
import { demoQaState } from '../elder/test-qa-fixture';
import { loadRealDataset } from '../orders/test-plan';
import { deferred, FakeGateway, fakeResult } from '../planner/test-fake-gateway';
import { StateStore } from '../state/store';
import { fakeSpeech, type FakeSpeech } from '../tripcard/test-dialect-gateway';
import {
  generateMemory,
  loadMemoryPhotos,
  MEMORY_PHOTO_URL_PREFIX,
  MemoryError,
  parseNarration,
  planScenes,
  sceneDurations,
  speechMsOf,
  type MemoryDeps,
} from '.';

const ds = loadRealDataset();
const quiet = { warn: () => {} };
const MEMORY_DIR = fileURLToPath(new URL('../data/memory', import.meta.url));
const presets = loadMemoryPhotos(MEMORY_DIR);
const ENDED_AT = '2026-11-01T19:00:00+08:00';
const YUE_VOICE = 'zh-HK-HiuGaaiNeural';
const url = (file: string) => `${MEMORY_PHOTO_URL_PREFIX}${file}`;

function endedState(): DemoState {
  const s = demoQaState(ds, ENDED_AT);
  s.tripCard!.tripEnded = true;
  return s;
}

const narrationJson = (n: number, tag = '') =>
  fakeResult(
    [],
    JSON.stringify({ items: Array.from({ length: n }, (_, i) => ({ dialect: `粤语旁白第${i + 1}句${tag}`, mandarin: `普通话字幕第${i + 1}句${tag}` })) }),
  );

let speeches: FakeSpeech[] = [];
afterEach(() => {
  for (const s of speeches) rmSync(s.dataDir, { recursive: true, force: true });
  speeches = [];
});

function setup(state: DemoState = endedState(), engine?: Parameters<typeof fakeSpeech>[0]) {
  const store = new StateStore({ state, logger: { log: () => {}, warn: () => {}, error: () => {} } });
  const gateway = new FakeGateway();
  const sp = fakeSpeech(engine);
  speeches.push(sp);
  const deps: MemoryDeps = { store, gateway: gateway as unknown as ModelGateway, speech: sp.speech, memoryDir: MEMORY_DIR, logger: quiet };
  return { store, gateway, sp, deps };
}

describe('预置照片', () => {
  it('memory.json 的每一条都有图片文件和署名', () => {
    expect(presets.map((p) => p.file).sort()).toEqual(
      [
        'badaling-great-wall.jpg',
        'bj-west-north-exit-2.jpg',
        'gz-south-trains.jpg',
        'mutianyu-great-wall.jpg',
        'palace-supreme-harmony.jpg',
        'pkx-terminal.jpg',
        'summer-palace-kunming-lake.jpg',
        'temple-of-heaven.jpg',
        'tiananmen-gate.jpg',
      ],
    );
    expect(presets.find((p) => p.attractionId === 'bj-tiananmen')?.file).toBe('tiananmen-gate.jpg');
    for (const p of presets) expect(p.source && p.author && p.license).toBeTruthy();
  });
});

describe('planScenes', () => {
  it('出发 → 每个游玩日 → 回家，按日期排，景点用对应的预置照片', () => {
    const scenes = planScenes(endedState(), presets);
    expect(scenes.map((s) => [s.role, s.date, s.place, s.photoUrl])).toEqual([
      ['depart', '2026-10-28', '广州南站', url('gz-south-trains.jpg')],
      ['day', '2026-10-29', '故宫博物院', url('palace-supreme-harmony.jpg')],
      ['day', '2026-10-30', '八达岭长城', url('badaling-great-wall.jpg')],
      ['day', '2026-10-31', '颐和园', url('summer-palace-kunming-lake.jpg')],
      ['day', '2026-11-01', '天坛公园', url('temple-of-heaven.jpg')],
      ['home', '2026-11-01', '北京大兴国际机场', url('pkx-terminal.jpg')],
    ]);
    expect(scenes[0]!.dateLabel).toBe('10月28日');
    expect(scenes.at(-1)!.caption).toBe('11月1日，从北京大兴国际机场坐飞机回家');
  });

  it('行程排的是慕田峪长城时用慕田峪的照片', () => {
    const s = endedState();
    const wall = s.tripCard!.days.find((d) => d.date === '2026-10-30')!;
    for (const slot of wall.slots) if (slot.kind === 'attraction') slot.attractionId = 'bj-mutianyu';
    const d30 = planScenes(s, presets).find((x) => x.date === '2026-10-30')!;
    expect([d30.photoUrl, d30.photoFrom]).toEqual([url('mutianyu-great-wall.jpg'), 'preset']);
  });

  it('长辈当天拍的照片排在预置照片前面', () => {
    const s = endedState();
    s.photos = [{ id: 'photo-1', url: '/media/photo-1.jpg', at: '2026-10-29T10:00:00+08:00', date: '2026-10-29' }];
    const day = planScenes(s, presets).filter((x) => x.date === '2026-10-29');
    expect(day.map((x) => [x.photoUrl, x.photoFrom])).toEqual([
      ['/media/photo-1.jpg', 'elder'],
      [url('palace-supreme-harmony.jpg'), 'preset'],
    ]);
  });

  it('景点没有对应照片时只用中性的旅途照片兜底，用完了这一天就不出场景；最多 8 个场景；没有行程卡时为空', () => {
    const s = endedState();
    const palace = s.tripCard!.days.find((d) => d.date === '2026-10-29')!;
    // 景山公园没有预置照片
    for (const slot of palace.slots) if (slot.kind === 'attraction') slot.attractionId = 'bj-jingshan';
    // 出发、回家已用掉广州南站和大兴机场，没有剩下的中性照片：这一天跳过
    expect(planScenes(s, presets).some((x) => x.date === '2026-10-29')).toBe(false);
    // 有还没用过的中性照片时用它
    const extra = { ...presets.find((p) => p.id === 'pkx-terminal')!, id: 'bj-west-hall', file: 'bj-west-hall.jpg', stationId: 'bj-west-x' };
    const d29 = planScenes(s, [...presets, extra]).find((x) => x.date === '2026-10-29')!;
    expect([d29.photoUrl, d29.photoFrom]).toEqual([url('bj-west-hall.jpg'), 'generic']);

    s.photos = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, url: `/media/p${i}.jpg`, at: `2026-10-30T1${i % 10}:00:00+08:00`, date: '2026-10-30' }));
    expect(planScenes(s, presets).length).toBeLessThanOrEqual(8);
    expect(planScenes({ ...s, tripCard: undefined }, presets)).toEqual([]);
  });
});

describe('兜底不用别的景点的照片', () => {
  it('每个游玩场景的预置照片要么标的就是这个景点，要么是没标景点的中性照片', () => {
    const byUrl = new Map(presets.map((p) => [url(p.file), p]));
    const nameOf = { get: (id: string) => ds.getAttraction(id)?.name };
    const s = endedState();
    // 把每天的景点都换成没有预置照片的
    const noPreset = ['bj-jingshan', 'bj-beihai', 'bj-shichahai', 'bj-qianmen-street', 'bj-national-museum'];
    s.tripCard!.days.forEach((d, i) => {
      for (const slot of d.slots) {
        if (slot.kind !== 'attraction') continue;
        slot.attractionId = noPreset[i % noPreset.length]!;
        slot.attractionName = nameOf.get(slot.attractionId)!;
      }
    });
    for (const list of [presets, [...presets].reverse()]) {
      for (const scene of planScenes(s, list).filter((x) => x.role === 'day')) {
        const p = byUrl.get(scene.photoUrl);
        if (!p) continue;
        expect(p.attractionId === undefined || nameOf.get(p.attractionId) === scene.place).toBe(true);
      }
    }
    // 原来的行程：每个景点场景的照片都标着这个景点
    for (const scene of planScenes(endedState(), presets).filter((x) => x.role === 'day')) {
      const p = byUrl.get(scene.photoUrl)!;
      expect(nameOf.get(p.attractionId!)).toBe(scene.place);
    }
  });
});

describe('旁白与时长', () => {
  const scenes = planScenes(endedState(), presets);

  it('条数不对或不是 JSON 时返回 undefined；单条太长时用模板句', () => {
    expect(parseNarration('不是 JSON', scenes)).toBeUndefined();
    expect(parseNarration(JSON.stringify({ items: [{ dialect: 'a', mandarin: 'b' }] }), scenes)).toBeUndefined();
    const items = scenes.map(() => ({ dialect: '好', mandarin: '好' }));
    items[1] = { dialect: '长'.repeat(60), mandarin: '长' };
    const r = parseNarration(JSON.stringify({ items }), scenes)!;
    expect(r[0]).toEqual({ dialect: '好', mandarin: '好' });
    expect(r[1]).toEqual({ dialect: scenes[1]!.captionYue, mandarin: scenes[1]!.caption });
  });

  it('每张至少 4 秒、语音 + 0.8 秒；总长不足 30 秒时拉长', () => {
    expect(speechMsOf('一二三四', 1000)).toBe(1000);
    expect(speechMsOf('x', 60_000)).toBe(10_000);
    expect(sceneDurations([10_000, 10_000, 10_000, 10_000])).toEqual([10_800, 10_800, 10_800, 10_800]);
    const short = sceneDurations([1000, 1000, 1000, 1000, 1000]);
    expect(short.every((ms) => ms >= 4000)).toBe(true);
    expect(short.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(30_000);
  });
});

describe('generateMemory', () => {
  it('一次模型调用写旁白，每个场景合成粤语语音，ready 并记时间线', async () => {
    const { store, gateway, sp, deps } = setup();
    gateway.push(narrationJson(6));
    const m = await generateMemory(deps);
    expect(m.status).toBe('ready');
    expect(m.title).toBe('爸妈北京之旅');
    expect(m.scenes).toHaveLength(6);
    expect(m.scenes.map((s) => s.date)).toEqual(['2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-01']);
    expect(m.scenes[0]).toMatchObject({ dialect: '粤语旁白第1句', mandarin: '普通话字幕第1句', audioUrl: expect.stringMatching(/^\/media\/tts\/[0-9a-f]{40}\.mp3$/) });
    expect(m.totalMs).toBe(m.scenes.reduce((a, s) => a + s.durationMs, 0));
    expect(m.totalMs).toBeGreaterThanOrEqual(30_000);
    expect(m.totalMs).toBeLessThanOrEqual(60_000);
    expect(sp.calls.map((c) => c.voice)).toEqual(Array(6).fill(YUE_VOICE));
    expect(gateway.requests).toHaveLength(1);
    expect(gateway.requests[0]!.request.textFormat?.name).toBe('memory_narration');
    expect(store.get().memory).toEqual(m);
    expect(store.get().timeline.at(-1)!.text).toMatch(/^已为爸妈生成回忆短片（6 个场景/);
  });

  it('模型失败时用模板句；语音合成失败的场景没有 audioUrl，仍然 ready', async () => {
    const { gateway, deps } = setup(endedState(), async () => {
      throw new Error('语音服务不可用');
    });
    gateway.push(new Error('调用超时'));
    const m = await generateMemory(deps);
    expect(m.status).toBe('ready');
    expect(m.scenes[1]).toMatchObject({ dialect: '10月29号，嚟到故宫博物院', mandarin: '10月29日，故宫博物院' });
    expect(m.scenes.every((s) => s.audioUrl === undefined)).toBe(true);
    expect(m.scenes.every((s) => s.durationMs >= 4000)).toBe(true);
  });

  it('没有行程卡时 409；生成中再次生成 409；完成后可以重新生成', async () => {
    const noCard = endedState();
    delete noCard.tripCard;
    await expect(generateMemory(setup(noCard).deps)).rejects.toMatchObject({ status: 409 });

    const { store, gateway, deps } = setup();
    const gate = deferred();
    gateway.push(async () => {
      await gate.promise;
      return narrationJson(6, 'A');
    });
    const first = generateMemory(deps);
    await new Promise((r) => setTimeout(r, 10));
    expect(store.get().memory).toMatchObject({ status: 'generating', progress: { stage: 'script' } });
    await expect(generateMemory(deps)).rejects.toBeInstanceOf(MemoryError);
    gate.resolve();
    const a = await first;
    gateway.push(narrationJson(6, 'B'));
    const b = await generateMemory(deps);
    expect(b.id).not.toBe(a.id);
    expect(store.get().memory!.scenes[0]!.dialect).toBe('粤语旁白第1句B');
  });

  it('没有可用照片时记为 failed（带原因），之后可以重试', async () => {
    const { store, gateway, deps } = setup();
    await expect(generateMemory(deps, { presets: [] })).rejects.toMatchObject({ status: 422 });
    expect(store.get().memory).toMatchObject({ status: 'failed', error: expect.stringContaining('照片') });
    gateway.push(narrationJson(6));
    expect((await generateMemory(deps)).status).toBe('ready');
  });

  it('生成中一键重置：这次的结果不再写入', async () => {
    const { store, gateway, deps } = setup();
    const gate = deferred();
    gateway.push(async () => {
      await gate.promise;
      return narrationJson(6);
    });
    const p = generateMemory(deps);
    await new Promise((r) => setTimeout(r, 10));
    store.reset();
    gate.resolve();
    await expect(p).rejects.toMatchObject({ status: 409 });
    expect(store.get().memory).toBeUndefined();
  });
});
