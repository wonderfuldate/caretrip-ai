// 素材丢失/恢复回归：只依赖最小行程卡，不依赖完整城市数据，也不访问模型、语音或 live 状态。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DemoState } from '../../shared/types';
import { fakeResult } from '../planner/test-fake-gateway';
import { createInitialState, StateStore } from '../state/store';
import { generateMemory, loadMemoryPhotos, type MemoryDeps } from '.';

const memoryDir = fileURLToPath(new URL('../data/memory', import.meta.url));
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function minimalState(): DemoState {
  const state = createInitialState({ baseDemo: '2026-10-29T18:00:00+08:00', now: 0 });
  state.tripCard = {
    orderId: 'memory-assets-test-order',
    primaryElderId: 'elder-test',
    legs: [],
    days: [{
      date: '2026-10-29',
      title: '故宫游玩',
      slots: [{ start: '09:00', kind: 'attraction', attractionId: 'bj-palace-museum', attractionName: '故宫博物院', text: '游览故宫' }],
    }],
    reminders: [],
    faq: [],
    overview: { mandarin: '北京之旅', dialect: '北京之旅' },
    dayCards: [],
    compiled: { dialectDone: true, audioDone: true },
    delivered: true,
    opened: true,
    tripEnded: true,
  };
  return state;
}

describe('回忆短片发布素材回归', () => {
  it('景点和交通照片都可读取为 JPEG，清单和署名对应', () => {
    const photos = loadMemoryPhotos(memoryDir);
    const credits = readFileSync(join(memoryDir, 'CREDITS.md'), 'utf8');
    expect(photos).toHaveLength(9);
    expect(new Set(photos.map((photo) => photo.id)).size).toBe(photos.length);
    expect(photos.find((photo) => photo.stationId === 'bj-west')?.file).toBe('bj-west-north-exit-2.jpg');
    for (const photo of photos) {
      const bytes = readFileSync(join(memoryDir, photo.file));
      expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
      expect(bytes.length).toBeGreaterThan(10_000);
      expect(credits).toContain(photo.file);
      expect(credits).toContain(photo.author);
      expect(credits).toContain(photo.source);
      expect(credits).toContain(photo.licenseUrl);
    }
  });

  it('缺素材时给出可操作的失败提示；恢复素材后原行程可直接重试成功', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'xiaoxing-memory-assets-'));
    tempDirs.push(emptyDir);
    const store = new StateStore({ state: minimalState() });
    const responses = vi.fn(async () => fakeResult([], 'offline test: use template narration'));
    const synthesize: MemoryDeps['speech']['synthesize'] = vi.fn(async (text, lang) => ({
      provider: 'browser' as const,
      handledByBrowser: true as const,
      text,
      lang,
      rate: 1,
      cached: false as const,
      ms: 0 as const,
    }));
    const deps: MemoryDeps = { store, gateway: { responses }, speech: { synthesize }, memoryDir: emptyDir, logger: { warn: () => {} }, realNow: () => 0 };

    await expect(generateMemory(deps)).rejects.toMatchObject({ status: 422 });
    expect(store.get().memory).toMatchObject({ status: 'failed', error: expect.stringContaining('添加本次行程期间拍摄的照片后重试') });
    expect(responses).not.toHaveBeenCalled();
    expect(synthesize).not.toHaveBeenCalled();
    const failedId = store.get().memory!.id;

    const ready = await generateMemory({ ...deps, memoryDir });
    expect(ready.status).toBe('ready');
    expect(ready.id).not.toBe(failedId);
    expect(ready.error).toBeUndefined();
    expect(ready.orderId).toBe('memory-assets-test-order');
    expect(ready.scenes.map((scene) => scene.photoUrl)).toEqual([
      '/memory-photos/gz-south-trains.jpg',
      '/memory-photos/palace-supreme-harmony.jpg',
      '/memory-photos/pkx-terminal.jpg',
    ]);
    expect(ready.totalMs).toBeGreaterThanOrEqual(30_000);
    expect(store.get().memory).toEqual(ready);
    expect(store.get().tripCard?.orderId).toBe('memory-assets-test-order');
  });
});
