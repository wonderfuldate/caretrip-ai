// 呼叫提示音：用 Web Audio 现场合成两声短促的“嘟嘟”（不引入音频文件）。
// 页面还没被点过时浏览器不允许出声，这时静默失败，只靠呼叫横幅的视觉提示。
type AudioContextCtor = new () => AudioContext;

let ctx: AudioContext | undefined;

function context(): AudioContext | undefined {
  if (ctx) return ctx;
  if (typeof window === 'undefined') return undefined;
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  const Ctor = w.AudioContext ?? w.webkitAudioContext;
  if (!Ctor) return undefined;
  try {
    ctx = new Ctor();
  } catch {
    return undefined;
  }
  return ctx;
}

/** 两声 0.35 秒的双音（440 + 480 Hz，类似电话铃） */
export async function playRing(): Promise<boolean> {
  const c = context();
  if (!c) return false;
  if (c.state !== 'running') {
    await Promise.race([c.resume().catch(() => undefined), new Promise((r) => setTimeout(r, 300))]);
  }
  if (c.state !== 'running') return false;
  const t0 = c.currentTime + 0.05;
  for (const start of [0, 0.55]) {
    for (const freq of [440, 480]) {
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0 + start);
      gain.gain.exponentialRampToValueAtTime(0.12, t0 + start + 0.03);
      gain.gain.setValueAtTime(0.12, t0 + start + 0.3);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + start + 0.35);
      osc.connect(gain);
      gain.connect(c.destination);
      osc.start(t0 + start);
      osc.stop(t0 + start + 0.4);
    }
  }
  return true;
}
