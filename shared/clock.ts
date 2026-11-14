// 演示时钟（前后端共用的纯函数，design.md 组件 3）。
// 当前演示时间 = baseDemo +（真实时间 − baseReal）× speed。
// - 跳转：baseDemo 设为目标时间，baseReal 设为当前真实时间，倍速不变。
// - 改倍速：先把 baseDemo 设为此刻的演示时间、baseReal 设为当前真实时间，再换倍速，演示时间保持连续。
// 前端用快照中的 serverNow 校正本机与服务端的时钟差：realNowMs = Date.now() + (serverNow − 收到快照时的 Date.now())。
import { fromEpochMs, toEpochMs, type IsoStr } from './time';

export interface DemoClock {
  /** 演示时间基准（北京时间 ISO） */
  baseDemo: IsoStr;
  /** 与 baseDemo 对应的真实时间（毫秒） */
  baseReal: number;
  /** 倍速：0 表示暂停，1 为正常，60 表示真实 1 秒 = 演示 1 分钟 */
  speed: number;
}

export const MIN_SPEED = 0;
export const MAX_SPEED = 600;

/** 倍速是否合法（0～600 的有限数） */
export function isValidSpeed(speed: unknown): speed is number {
  return typeof speed === 'number' && Number.isFinite(speed) && speed >= MIN_SPEED && speed <= MAX_SPEED;
}

/** 当前演示时间（毫秒，不取整） */
export function demoNowMs(clock: DemoClock, realNowMs: number): number {
  return toEpochMs(clock.baseDemo) + (realNowMs - clock.baseReal) * clock.speed;
}

/** 当前演示时间（北京时间 ISO，精确到秒） */
export function demoNow(clock: DemoClock, realNowMs: number): IsoStr {
  return fromEpochMs(demoNowMs(clock, realNowMs));
}

/** 跳转到目标演示时间（可以往前或往后），倍速不变 */
export function jumpClock(clock: DemoClock, targetIso: IsoStr, realNowMs: number): DemoClock {
  return { baseDemo: fromEpochMs(toEpochMs(targetIso)), baseReal: realNowMs, speed: clock.speed };
}

/**
 * 改倍速，保持当前演示时间连续。
 * baseDemo 只精确到秒，舍去的不足 1 秒的部分折算进 baseReal（新倍速为 0 时直接舍去）。
 */
export function setSpeed(clock: DemoClock, speed: number, realNowMs: number): DemoClock {
  if (!isValidSpeed(speed)) throw new RangeError(`倍速应为 ${MIN_SPEED}～${MAX_SPEED} 之间的数，收到 ${String(speed)}`);
  const nowMs = demoNowMs(clock, realNowMs);
  const baseDemo = fromEpochMs(nowMs);
  const frac = nowMs - toEpochMs(baseDemo);
  const baseReal = speed > 0 ? realNowMs - frac / speed : realNowMs;
  return { baseDemo, baseReal, speed };
}
