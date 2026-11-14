// 回忆短片下载（任务 13.2；需求 23.3）：在浏览器里把幻灯片按实际时长画到 canvas 上，配上各场景的语音，
// 用 MediaRecorder 录成 webm。录制是实时的（短片多长就录多久），没有语音的场景在视频里没有声音。
// 不支持 MediaRecorder / canvas.captureStream / webm 的浏览器（如 Safari）隐藏下载按钮。
import type { MemoryReel } from '../../../shared/types';
import { kenBurnsAt, kenBurnsOf, MEMORY_FADE_MS, pickWebmMime, wrapText } from './memory';

const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 30;

/** 不能下载的原因；能下载时为 undefined */
export function recordUnsupportedReason(): string | undefined {
  if (typeof window === 'undefined' || typeof MediaRecorder === 'undefined') return '当前浏览器不支持录制视频，请用电脑版 Chrome 或 Edge 下载';
  if (typeof HTMLCanvasElement === 'undefined' || !('captureStream' in HTMLCanvasElement.prototype)) return '当前浏览器不支持录制画面，请用电脑版 Chrome 或 Edge 下载';
  if (typeof AudioContext === 'undefined') return '当前浏览器不支持录制声音，请用电脑版 Chrome 或 Edge 下载';
  if (!pickWebmMime((m) => MediaRecorder.isTypeSupported(m))) return '当前浏览器不支持 webm 视频，请用电脑版 Chrome 或 Edge 下载';
  return undefined;
}

function loadImage(url: string): Promise<HTMLImageElement | undefined> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(undefined);
    img.src = url;
  });
}

async function loadAudio(ctx: AudioContext, url: string | undefined): Promise<AudioBuffer | undefined> {
  if (!url) return undefined;
  try {
    const res = await fetch(url);
    if (!res.ok) return undefined;
    return await ctx.decodeAudioData(await res.arrayBuffer());
  } catch {
    return undefined;
  }
}

function drawCover(g: CanvasRenderingContext2D, img: HTMLImageElement, index: number, t: number, alpha: number): void {
  const kb = kenBurnsAt(kenBurnsOf(index), t);
  const s = Math.max(WIDTH / img.naturalWidth, HEIGHT / img.naturalHeight) * kb.scale;
  const w = img.naturalWidth * s;
  const h = img.naturalHeight * s;
  g.globalAlpha = alpha;
  g.drawImage(img, (WIDTH - w) / 2 + (kb.x / 100) * WIDTH, (HEIGHT - h) / 2 + (kb.y / 100) * HEIGHT, w, h);
  g.globalAlpha = 1;
}

function drawText(g: CanvasRenderingContext2D, reel: MemoryReel, index: number): void {
  const scene = reel.scenes[index]!;
  const grad = g.createLinearGradient(0, HEIGHT * 0.5, 0, HEIGHT);
  grad.addColorStop(0, 'rgba(0,0,0,0)');
  grad.addColorStop(1, 'rgba(0,0,0,0.75)');
  g.fillStyle = grad;
  g.fillRect(0, HEIGHT * 0.5, WIDTH, HEIGHT * 0.5);
  const font = '"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif';
  g.fillStyle = '#fff';
  g.textBaseline = 'alphabetic';
  g.font = `600 26px ${font}`;
  g.globalAlpha = 0.85;
  g.fillText(reel.title, 48, 60);
  g.globalAlpha = 1;
  g.font = `400 28px ${font}`;
  g.fillText(`${scene.dateLabel}${scene.place ? ` · ${scene.place}` : ''}`, 48, HEIGHT - 150);
  g.font = `600 44px ${font}`;
  const lines = wrapText(scene.mandarin, WIDTH - 96, (x) => g.measureText(x).width, 2);
  lines.forEach((line, i) => g.fillText(line, 48, HEIGHT - 90 + i * 56 - (lines.length - 1) * 56));
}

export interface RecordProgress {
  /** 还要多少秒 */
  remainingSec: number;
}

/** 录成 webm；onProgress 每秒回调一次剩余秒数。signal 取消时以“已取消”失败 */
export async function recordMemoryReel(reel: MemoryReel, onProgress: (p: RecordProgress) => void, signal?: AbortSignal): Promise<Blob> {
  const mime = pickWebmMime((m) => MediaRecorder.isTypeSupported(m))!;
  const ctx = new AudioContext();
  try {
    const [images, buffers] = await Promise.all([
      Promise.all(reel.scenes.map((s) => loadImage(s.photoUrl))),
      Promise.all(reel.scenes.map((s) => loadAudio(ctx, s.audioUrl))),
    ]);
    const canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    const g = canvas.getContext('2d')!;
    const dest = ctx.createMediaStreamDestination();
    const stream = new MediaStream([...canvas.captureStream(FPS).getVideoTracks(), ...dest.stream.getAudioTracks()]);
    const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2_500_000 });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    const stopped = new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
    });
    await ctx.resume();

    const starts: number[] = [];
    let acc = 0;
    for (const s of reel.scenes) {
      starts.push(acc);
      acc += s.durationMs;
    }
    const total = acc;
    let current = -1;
    const t0 = performance.now();
    recorder.start(1000);

    await new Promise<void>((resolve, reject) => {
      let lastSec = -1;
      // setInterval 而不是 requestAnimationFrame：页面切到后台时 rAF 会停，录出来的画面会卡住
      const timer = setInterval(() => {
        if (signal?.aborted) {
          clearInterval(timer);
          reject(new Error('已取消'));
          return;
        }
        const now = performance.now() - t0;
        if (now >= total) {
          clearInterval(timer);
          resolve();
          return;
        }
        let i = starts.findIndex((st, k) => now >= st && now < st + reel.scenes[k]!.durationMs);
        if (i < 0) i = reel.scenes.length - 1;
        if (i !== current) {
          current = i;
          const buf = buffers[i];
          if (buf) {
            const src = ctx.createBufferSource();
            src.buffer = buf;
            src.connect(dest);
            src.start();
          }
        }
        const local = now - starts[i]!;
        const dur = reel.scenes[i]!.durationMs;
        g.fillStyle = '#111';
        g.fillRect(0, 0, WIDTH, HEIGHT);
        const prev = i > 0 ? images[i - 1] : undefined;
        const fade = Math.min(1, local / MEMORY_FADE_MS);
        if (prev && fade < 1) drawCover(g, prev, i - 1, 1, 1);
        const img = images[i];
        if (img) drawCover(g, img, i, local / dur, i === 0 ? 1 : fade);
        drawText(g, reel, i);
        const sec = Math.ceil((total - now) / 1000);
        if (sec !== lastSec) {
          lastSec = sec;
          onProgress({ remainingSec: sec });
        }
      }, 1000 / FPS);
    }).finally(() => {
      if (recorder.state !== 'inactive') recorder.stop();
    });
    await stopped;
    for (const tr of stream.getTracks()) tr.stop();
    return new Blob(chunks, { type: 'video/webm' });
  } finally {
    void ctx.close();
  }
}

/** 触发浏览器下载 */
export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
