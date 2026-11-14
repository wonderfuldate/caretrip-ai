// 收到行程卡的提示音（需求 10.2）：用 Web Audio 现场合成一段柔和的“叮咚”，不引入音频文件。
// 浏览器的自动播放限制：页面还没被点过时 AudioContext 处于 suspended，playChime 返回 blocked，
// 界面显示“点一下开启声音”；用户点击时 unlockChime() 恢复，之后的提示音可以正常播放。
type AudioContextCtor = new () => AudioContext;

export type ChimeResult = 'played' | 'blocked' | 'unavailable';

/** 叮（E5）、咚（C5）：开始时刻和持续时间（秒） */
export const CHIME_NOTES: readonly { freq: number; at: number; dur: number }[] = [
  { freq: 659.25, at: 0, dur: 1.0 },
  { freq: 523.25, at: 0.42, dur: 1.5 },
];
/** 音量为 1 时的峰值增益（柔和，不刺耳） */
const PEAK_GAIN = 0.3;
/** 恢复 AudioContext 最多等这么久（没有用户手势时 resume() 可能一直不返回） */
const RESUME_WAIT_MS = 300;
/** 两次提示音至少间隔（防止重复渲染时叠在一起） */
const MIN_GAP_MS = 1500;

let ctx: AudioContext | undefined;
let lastPlayedAt = 0;

function audioContextCtor(): AudioContextCtor | undefined {
  if (typeof window === 'undefined') return undefined;
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext ?? w.webkitAudioContext;
}

function context(): AudioContext | undefined {
  if (ctx) return ctx;
  const Ctor = audioContextCtor();
  if (!Ctor) return undefined;
  try {
    ctx = new Ctor();
  } catch {
    return undefined;
  }
  return ctx;
}

function isRunning(c: AudioContext): boolean {
  return c.state === 'running';
}

/** 一个带少许泛音的正弦音：快速起音、指数衰减，像门铃 */
function tone(c: AudioContext, freq: number, start: number, dur: number, peak: number): void {
  for (const [mult, share] of [
    [1, 1],
    [2, 0.12],
  ] as const) {
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq * mult;
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak * share), start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    osc.connect(gain);
    gain.connect(c.destination);
    osc.start(start);
    osc.stop(start + dur + 0.05);
  }
}

/** 播放一次“叮咚”；volume 0～1（与语音的音量一致） */
export async function playChime(volume = 1): Promise<ChimeResult> {
  const c = context();
  if (!c) return 'unavailable';
  if (!isRunning(c)) {
    await Promise.race([c.resume().catch(() => undefined), new Promise((r) => setTimeout(r, RESUME_WAIT_MS))]);
  }
  if (!isRunning(c)) return 'blocked';
  const nowMs = Date.now();
  if (nowMs - lastPlayedAt < MIN_GAP_MS) return 'played';
  lastPlayedAt = nowMs;
  const v = Math.min(1, Math.max(0, Number.isFinite(volume) ? volume : 1));
  if (v <= 0) return 'played';
  const t0 = c.currentTime + 0.05;
  for (const n of CHIME_NOTES) tone(c, n.freq, t0 + n.at, n.dur, PEAK_GAIN * v);
  return 'played';
}

/** 在用户手势里调用：恢复被自动播放限制暂停的 AudioContext */
export function unlockChime(): void {
  const c = context();
  if (c && !isRunning(c)) void c.resume().catch(() => undefined);
}

/** 页面上的下一次点击或按键时自动 unlockChime()；返回取消监听的函数 */
export function installChimeUnlock(target: Pick<Document, 'addEventListener' | 'removeEventListener'> = document): () => void {
  const handler = () => {
    if (!ctx || !isRunning(ctx)) unlockChime();
  };
  const opts = { capture: true, passive: true } as const;
  target.addEventListener('pointerdown', handler, opts);
  target.addEventListener('keydown', handler, opts);
  return () => {
    target.removeEventListener('pointerdown', handler, opts);
    target.removeEventListener('keydown', handler, opts);
  };
}
