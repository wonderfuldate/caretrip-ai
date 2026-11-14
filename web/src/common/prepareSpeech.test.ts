import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';
import { prepareSpeech } from './prepareSpeech';

vi.mock('./api', () => ({ api: { post: vi.fn() } }));
const post = vi.mocked(api.post);

describe('prepareSpeech', () => {
  beforeEach(() => { post.mockReset(); });

  it('预生成的音频直接播放，不重新合成', async () => {
    const item = { key: 'message', url: '/media/voice.wav', text: '留言' };
    await expect(prepareSpeech(item, new AbortController().signal)).resolves.toBe(item);
    expect(post).not.toHaveBeenCalled();
  });

  it('无音频的动态提示按当前原文和语言合成，保留播放标识', async () => {
    post.mockResolvedValue({ ok: true, audioUrl: '/media/tts/current.mp3' });
    const item = { key: 'countdown', text: '  后天十点出发  ', lang: 'yue' as const };
    const signal = new AbortController().signal;
    await expect(prepareSpeech(item, signal)).resolves.toEqual({ ...item, url: '/media/tts/current.mp3' });
    expect(post).toHaveBeenCalledWith('/api/speech', { text: '后天十点出发', lang: 'yue' }, { signal, timeoutMs: 15_000 });
  });

  it('服务选择浏览器或临时失败时保留文字兜底', async () => {
    const item = { text: '慢慢走', lang: 'cmn' as const };
    post.mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(new Error('offline'));
    await expect(prepareSpeech(item, new AbortController().signal)).resolves.toBe(item);
    await expect(prepareSpeech(item, new AbortController().signal)).resolves.toBe(item);
  });

  it('离开页面后即使合成迟到，也不会返回可播放的旧提示', async () => {
    let resolve!: (value: unknown) => void;
    post.mockImplementation(() => new Promise((r) => { resolve = r; }) as never);
    const controller = new AbortController();
    const pending = prepareSpeech({ text: '旧提示' }, controller.signal);
    controller.abort();
    resolve({ ok: true, audioUrl: '/media/tts/old.mp3' });
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
