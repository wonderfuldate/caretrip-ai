import { describe, expect, it } from 'vitest';
import type { PhotoAnswer } from '../../../../shared/types';
import { ApiError } from '../../common';
import {
  beginLocalPhoto,
  endLocalPhoto,
  fitWithin,
  isLocalPhotoPending,
  markPhotoAnswerSeen,
  MAX_SEEN_IDS,
  PHOTO_TEXT,
  photoErrorText,
  photoSpeechOf,
  pushedPhotoAnswer,
  readSeenPhotoAnswers,
  showMandarin,
} from './logic';

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
}

const answer = (patch: Partial<PhotoAnswer> = {}): PhotoAnswer => ({
  id: 'photo-answer-1',
  at: '2026-10-28T18:30:00+08:00',
  orderId: 'TC1',
  realAt: 1,
  photoUrl: '/photos/a.jpg',
  matched: true,
  dialect: '向前行。',
  mandarin: '往前走。',
  ...patch,
});

describe('照片缩放', () => {
  it('长边缩到 1280 以内，保持比例，小图不放大', () => {
    expect(fitWithin(4000, 3000)).toEqual({ width: 1280, height: 960 });
    expect(fitWithin(3000, 4000)).toEqual({ width: 960, height: 1280 });
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
    expect(fitWithin(0, 600)).toEqual({ width: 0, height: 0 });
  });
});

describe('回答页', () => {
  it('播报方言：有合成语音时带地址；普通话小字只在和方言不同时显示', () => {
    expect(photoSpeechOf(answer({ audioUrl: '/media/tts/x.mp3' }), 'yue')).toEqual({
      key: 'elder-photo:photo-answer-1',
      text: '向前行。',
      lang: 'yue',
      url: '/media/tts/x.mp3',
    });
    expect(photoSpeechOf(answer(), 'cmn')).not.toHaveProperty('url');
    expect(showMandarin(answer())).toBe(true);
    expect(showMandarin(answer({ dialect: '往前走。', mandarin: '往前走。' }))).toBe(false);
  });

  it('出错时：没有行程卡（409）或没有成功', () => {
    const err = (status: number) => new ApiError('x', { status, kind: 'http', method: 'POST', path: '/api/elder/photo' });
    expect(photoErrorText(err(409))).toBe(PHOTO_TEXT.noTrip);
    expect(photoErrorText(err(500))).toBe(PHOTO_TEXT.failed);
    expect(photoErrorText(new Error('照片格式不支持'))).toBe(PHOTO_TEXT.failed);
  });
});

describe('演示控制条触发的回答', () => {
  const state = (a?: PhotoAnswer) => ({ tripCard: { orderId: 'TC1' } as never, ...(a ? { lastPhotoAnswer: a } : {}) });

  it('当前行程卡的新回答才弹出；看过的、别的订单的、本机正在拍照时都不弹', () => {
    expect(pushedPhotoAnswer(state(answer()), new Set(), false)).toEqual(answer());
    expect(pushedPhotoAnswer(state(), new Set(), false)).toBeUndefined();
    expect(pushedPhotoAnswer(undefined, new Set(), false)).toBeUndefined();
    expect(pushedPhotoAnswer(state(answer()), new Set(['photo-answer-1']), false)).toBeUndefined();
    expect(pushedPhotoAnswer(state(answer({ orderId: 'TC0' })), new Set(), false)).toBeUndefined();
    expect(pushedPhotoAnswer({ lastPhotoAnswer: answer() }, new Set(), false)).toBeUndefined();
    expect(pushedPhotoAnswer(state(answer()), new Set(), true)).toBeUndefined();
  });

  it('看过的编号记在存储里，只留最近的，重复记一次挪到最后', () => {
    const s = memoryStorage();
    expect(readSeenPhotoAnswers(s)).toEqual([]);
    for (let i = 0; i < MAX_SEEN_IDS + 5; i += 1) markPhotoAnswerSeen(`a${i}`, s);
    const ids = readSeenPhotoAnswers(s);
    expect(ids).toHaveLength(MAX_SEEN_IDS);
    expect(ids[0]).toBe('a5');
    markPhotoAnswerSeen('a5', s);
    expect(readSeenPhotoAnswers(s).at(-1)).toBe('a5');
    expect(readSeenPhotoAnswers(s)).toHaveLength(MAX_SEEN_IDS);
    s.setItem('xiaoxing.elder.photoSeen', '{坏的');
    expect(readSeenPhotoAnswers(s)).toEqual([]);
  });

  it('本机拍照问路期间为忙，结束后恢复', () => {
    expect(isLocalPhotoPending()).toBe(false);
    beginLocalPhoto();
    expect(isLocalPhotoPending()).toBe(true);
    endLocalPhoto();
    expect(isLocalPhotoPending()).toBe(false);
    endLocalPhoto();
    expect(isLocalPhotoPending()).toBe(false);
  });
});
