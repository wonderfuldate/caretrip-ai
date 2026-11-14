import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Elder, ProfileItem } from '../../shared/types';
import { filterCareQuestions } from '../planner/care';
import { createInitialState } from '../state/store';
import {
  applySavedProfiles,
  elderKey,
  emptyProfiles,
  findSavedProfile,
  loadSavedProfiles,
  profilesFileOf,
  sameElderKey,
  toSavedItems,
  upsertSavedProfiles,
  writeSavedProfiles,
  type SavedProfilesFile,
} from './store';

const AT = '2026-10-26T20:00:00+08:00';
const quiet = { warn: () => {} };

const mom: Elder = { id: 'mom', title: '妈妈', name: '陈秀英', age: 66, phone: '13800000101', dialect: 'yue', isPrimary: true };
const dad: Elder = { id: 'dad', title: '爸爸', name: '林国强', age: 70, phone: '13800000102', dialect: 'yue', isPrimary: false };

const profile: ProfileItem[] = [
  { id: 'form-mom-language', elderId: 'mom', dimension: 'language', text: '会讲粤语', source: 'form' },
  { id: 'p1', elderId: 'mom', dimension: 'mobility', text: '膝盖不好，爬不了台阶', source: 'answer' },
  { id: 'p2', elderId: 'mom', dimension: 'health', text: '早晚吃降压药', source: 'inferred' },
  { id: 'p3', elderId: 'mom', dimension: 'diet', text: '少油少盐', source: 'form' },
  { id: 'p4', elderId: 'dad', dimension: 'routine', text: '午饭后要午睡', source: 'answer' },
  { id: 'p5', elderId: 'dad', dimension: 'routine', text: '午饭后要午睡', source: 'answer' },
];

describe('elderKey 和匹配', () => {
  it('姓名去空白、手机号只留数字', () => {
    expect(elderKey({ name: ' 陈 秀英 ', phone: '138-0000-0101' })).toBe('陈秀英|13800000101');
    expect(elderKey({ name: '陈秀英', phone: '+86 138 0000 0101' })).toBe('陈秀英|13800000101');
    expect(elderKey({ name: 'Ann Lee' })).toBe('annlee');
  });

  it('姓名相同、手机号相同或有一边没有手机号时是同一位长辈', () => {
    expect(sameElderKey('陈秀英|13800000101', '陈秀英|13800000101')).toBe(true);
    expect(sameElderKey('陈秀英', '陈秀英|13800000101')).toBe(true);
    expect(sameElderKey('陈秀英|13800000101', '陈秀英|13900000000')).toBe(false);
    expect(sameElderKey('陈秀英|13800000101', '林国强|13800000101')).toBe(false);
  });

  it('findSavedProfile 按 key 找到同一位长辈', () => {
    const { file } = upsertSavedProfiles(emptyProfiles(), [mom, dad], profile, AT);
    expect(findSavedProfile(file, { name: '陈秀英 ', phone: '13800000101' })?.title).toBe('妈妈');
    expect(findSavedProfile(file, { name: '陈秀英', phone: '13999999999' })).toBeUndefined();
    expect(findSavedProfile(file, { name: '王芳', phone: '13800000101' })).toBeUndefined();
  });
});

describe('保存', () => {
  it('不保存表单生成的条目，子女改过的条目按子女回答保存，重复的只留一条', () => {
    expect(toSavedItems(profile, 'mom', AT)).toEqual([
      { dimension: 'mobility', text: '膝盖不好，爬不了台阶', source: 'answer', savedAt: AT },
      { dimension: 'health', text: '早晚吃降压药', source: 'inferred', savedAt: AT },
      { dimension: 'diet', text: '少油少盐', source: 'answer', savedAt: AT },
    ]);
    expect(toSavedItems(profile, 'dad', AT)).toHaveLength(1);
  });

  it('同一位长辈再次保存时覆盖条目、保留首次保存时间；只有表单信息的长辈不保存', () => {
    const first = upsertSavedProfiles(emptyProfiles(), [mom, dad], profile, AT);
    expect(first.saved.map((e) => e.key)).toEqual(['陈秀英|13800000101', '林国强|13800000102']);
    const later = '2026-11-02T10:00:00+08:00';
    const onlyForm = profile.filter((p) => p.elderId === 'mom' && p.id !== 'p2' && p.id !== 'p3');
    const second = upsertSavedProfiles(first.file, [mom, { ...dad, id: 'dad2' }], onlyForm, later);
    expect(second.empty).toEqual(['爸爸']);
    expect(second.file.elders).toHaveLength(2);
    const m = second.file.elders[0]!;
    expect(m).toMatchObject({ savedAt: AT, updatedAt: later });
    expect(m.items.map((i) => i.text)).toEqual(['膝盖不好，爬不了台阶']);
    // 输入不被修改
    expect(first.file.elders[0]!.items).toHaveLength(3);
  });

  it('文件读写：不存在时为空，写入后能读回，损坏时按空处理', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xiaoxing-profiles-'));
    try {
      expect(loadSavedProfiles(dir, quiet)).toEqual(emptyProfiles());
      const { file } = upsertSavedProfiles(emptyProfiles(), [mom], profile, AT);
      writeSavedProfiles(dir, file);
      expect(loadSavedProfiles(dir, quiet)).toEqual(file);
      expect(JSON.parse(readFileSync(profilesFileOf(dir), 'utf8')).version).toBe(1);
      writeFileSync(profilesFileOf(dir), '{ broken', 'utf8');
      expect(loadSavedProfiles(dir, quiet)).toEqual(emptyProfiles());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('applySavedProfiles', () => {
  const saved: SavedProfilesFile = upsertSavedProfiles(emptyProfiles(), [mom], profile, AT).file;

  function draft() {
    const d = createInitialState({ baseDemo: AT });
    d.request = {
      childTitle: '女儿',
      packageType: 'gift',
      elders: [mom, dad],
      origin: '广州',
      destination: '北京',
      aiRecommend: false,
      departDate: '2026-10-28',
      returnDate: '2026-11-01',
      pickup: { type: 'car' },
      emergencyContact: { name: '林晓', phone: '13800000103' },
    };
    d.profile = [profile[0]!];
    return d;
  }

  it('带出条目并标记 saved，对应维度记为已回答，对话里提示确认', () => {
    const d = draft();
    const applied = applySavedProfiles(d, saved, { at: AT });
    expect(applied).toEqual([{ elderId: 'mom', title: '妈妈', key: '陈秀英|13800000101', count: 3 }]);
    expect(d.profile.filter((p) => p.saved)).toEqual([
      { id: 'saved-mom-1', elderId: 'mom', dimension: 'mobility', text: '膝盖不好，爬不了台阶', source: 'answer', saved: true },
      { id: 'saved-mom-2', elderId: 'mom', dimension: 'health', text: '早晚吃降压药', source: 'inferred', saved: true },
      { id: 'saved-mom-3', elderId: 'mom', dimension: 'diet', text: '少油少盐', source: 'answer', saved: true },
    ]);
    expect(d.careAsked.answered).toEqual(['mom:mobility', 'mom:health', 'mom:diet']);
    expect(d.chat).toEqual([{ role: 'progress', text: '已带出妈妈上次的出行画像（3 条），请确认是否仍然准确', at: AT }]);

    // 这些维度不再追问，爸爸的照常追问
    const q = (elderId: string, dimension: ProfileItem['dimension']) => ({ elderId, dimension, text: '？' });
    const kept = filterCareQuestions([q('mom', 'mobility'), q('mom', 'diet'), q('dad', 'mobility')], {
      careAsked: d.careAsked,
      plan: undefined,
    });
    expect(kept.map((x) => `${x.elderId}:${x.dimension}`)).toEqual(['dad:mobility']);
  });

  it('没有保存的画像时什么都不改', () => {
    const d = draft();
    expect(applySavedProfiles(d, emptyProfiles(), { at: AT })).toEqual([]);
    expect(d.profile).toEqual([profile[0]]);
    expect(d.careAsked.answered).toEqual([]);
    expect(d.chat).toEqual([]);
  });
});
