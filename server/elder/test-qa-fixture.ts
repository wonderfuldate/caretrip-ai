// 长辈问答测试用的演示状态：真实数据编译的演示行程卡（tripcard/test-card.ts 的输入），
// 模拟方言改写和语音预合成都已完成：常见问题的方言答案为“粤：普通话原文”，语音为假地址。只给测试使用。
import { createHash } from 'node:crypto';
import type { DemoState } from '../../shared/types';
import type { Dataset } from '../dataset';
import { createInitialState } from '../state/store';
import { compileTripCard } from '../tripcard/compile';
import { DEMO_PAID_AT, demoTripCardInput } from '../tripcard/test-card';

/** 预合成语音的假地址（格式与真实地址相同，文件并不存在） */
export const fakeAudioUrl = (text: string): string => `/media/tts/${createHash('sha1').update(text, 'utf8').digest('hex')}.mp3`;

/** 带出行信息、方案、画像和演示行程卡的状态；演示时钟暂停在 at */
export function demoQaState(ds: Dataset, at: string): DemoState {
  const input = demoTripCardInput(ds, DEMO_PAID_AT);
  const card = compileTripCard(input);
  for (const f of card.faq) {
    f.answerDialect = `粤：${f.answerMandarin}`;
    f.audioUrl = fakeAudioUrl(f.answerDialect);
  }
  card.compiled = { dialectDone: true, audioDone: true };
  card.delivered = true;
  card.opened = true;
  const state = createInitialState({ baseDemo: at });
  state.clock.speed = 0;
  state.request = input.request;
  state.plan = input.plan;
  state.profile = [...input.profile];
  state.tripCard = card;
  return state;
}
