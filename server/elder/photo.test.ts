// 拍照问路的纯函数：模型输出的整理、照片文件名、预置照片清单。
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadRealDataset } from '../orders/test-plan';
import { interpretPhotoOutput, isSafePhotoName, loadPhotoPresets, PHOTO_UNCLEAR } from './photo';

const PHOTOS_DIR = fileURLToPath(new URL('../data/photos', import.meta.url));

describe('interpretPhotoOutput', () => {
  const out = (o: object) => JSON.stringify(o);

  it('粤语：用方言回答，普通话对照为空时用方言代替；容忍代码块', () => {
    const text = '```json\n' + out({ signText: ' ↑ 出口 ', matched: true, directionMandarin: '', directionDialect: '向前行就系出口。' }) + '\n```';
    expect(interpretPhotoOutput(text, 'yue')).toEqual({ matched: true, signText: '↑ 出口', dialect: '向前行就系出口。', mandarin: '向前行就系出口。', parsed: true });
  });

  it('长辈讲普通话：方言回答就是普通话', () => {
    const r = interpretPhotoOutput(out({ signText: '出口', matched: true, directionMandarin: '往前走就是出口。', directionDialect: '向前行。' }), 'cmn');
    expect(r).toMatchObject({ matched: true, dialect: '往前走就是出口。', mandarin: '往前走就是出口。' });
  });

  it('matched 为 false、方向为空或不是 JSON：看不清楚', () => {
    expect(interpretPhotoOutput(out({ signText: '', matched: false, directionMandarin: 'x', directionDialect: 'y' }), 'yue')).toEqual({
      matched: false,
      dialect: PHOTO_UNCLEAR.yue,
      mandarin: PHOTO_UNCLEAR.mandarin,
      parsed: true,
    });
    expect(interpretPhotoOutput(out({ signText: '出口', matched: true, directionMandarin: '', directionDialect: '' }), 'yue')).toMatchObject({
      matched: false,
      signText: '出口',
    });
    expect(interpretPhotoOutput('看不清', 'cmn')).toEqual({ matched: false, dialect: PHOTO_UNCLEAR.mandarin, mandarin: PHOTO_UNCLEAR.mandarin, parsed: false });
  });
});

describe('预置照片', () => {
  it('文件名只接受简单的图片文件名', () => {
    expect(isSafePhotoName('bj-west-north-exit-2.jpg')).toBe(true);
    expect(isSafePhotoName('a.WEBP')).toBe(true);
    for (const bad of ['../a.jpg', 'a/b.jpg', 'a..jpg', '.a.jpg', 'a.json', 'a.jpg.txt', 'a_b.jpg', '']) expect(isSafePhotoName(bad), bad).toBe(false);
  });

  it('photos.json 的照片都在，车站和景点编号都是数据集里的', () => {
    const ds = loadRealDataset();
    const presets = loadPhotoPresets(PHOTOS_DIR);
    expect(presets.length).toBeGreaterThanOrEqual(4);
    for (const p of presets) {
      if (p.stationId) expect(ds.getStation(p.stationId), p.id).toBeDefined();
      if (p.attractionId) expect(ds.getAttraction(p.attractionId), p.id).toBeDefined();
      expect(p.source).toMatch(/^https:\/\/commons\.wikimedia\.org\/wiki\/File:/);
    }
  });
});
