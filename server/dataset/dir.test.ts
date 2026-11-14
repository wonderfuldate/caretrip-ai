// 数据目录的读取与子目录合并（readDatasetDir / loadDatasetFromDir），用临时目录测试。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  DATASET_FILES,
  DatasetValidationError,
  loadDatasetFromDir,
  readDatasetDir,
  readDatasetDirWithSources,
  type DatasetIssue,
  type DatasetKey,
} from './index';
import { makeRawDataset, type RawDataset } from './test-fixture';

const root = mkdtempSync(join(tmpdir(), 'xiaoxing-dataset-dir-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let seq = 0;
const newDir = () => {
  seq += 1;
  const dir = join(root, `case-${seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** 把若干字段写成目录下的 JSON 文件 */
function writeFiles(dir: string, data: Partial<Record<DatasetKey, unknown>>): void {
  mkdirSync(dir, { recursive: true });
  for (const [key, value] of Object.entries(data) as [DatasetKey, unknown][]) {
    writeFileSync(join(dir, DATASET_FILES[key]), JSON.stringify(value, null, 2), 'utf8');
  }
}

/** 顶层放北京、广州的数据，杭州的目的地、车站、酒店、景点放到 hangzhou 子目录 */
function writeSplit(dir: string): { top: RawDataset; hz: Partial<Record<DatasetKey, unknown[]>> } {
  const top = makeRawDataset();
  const isHz = (x: { id: string }) => x.id.startsWith('hz-') || x.id === 'hangzhou';
  const hz = {
    destinations: top.destinations.filter(isHz),
    stations: top.stations.filter(isHz),
    hotels: top.hotels.filter(isHz),
    attractions: top.attractions.filter(isHz),
  };
  top.destinations = top.destinations.filter((x) => !isHz(x));
  top.stations = top.stations.filter((x) => !isHz(x));
  top.hotels = top.hotels.filter((x) => !isHz(x));
  top.attractions = top.attractions.filter((x) => !isHz(x));
  writeFiles(dir, top);
  writeFiles(join(dir, 'hangzhou'), hz);
  return { top, hz };
}

/** 期望校验失败，返回全部问题 */
function validationIssues(dir: string): DatasetIssue[] {
  try {
    loadDatasetFromDir(dir);
  } catch (err) {
    if (err instanceof DatasetValidationError) return err.issues;
    throw err;
  }
  throw new Error('期望校验失败，实际通过了');
}

const ids = (list: unknown) => (list as { id: string }[]).map((x) => x.id);

describe('readDatasetDir 合并子目录', () => {
  it('子目录的数组追加到顶层数组之后，查询可以用上子目录的数据', () => {
    const dir = newDir();
    const { top } = writeSplit(dir);
    const raw = readDatasetDir(dir);
    expect(ids(raw.stations)).toEqual([...ids(top.stations), 'hz-east']);
    expect(ids(raw.destinations)).toEqual(['beijing', 'hangzhou']);
    // 子目录中没有的文件不受影响
    expect(raw.trains).toEqual(top.trains);
    expect(raw.demoStory).toEqual(top.demoStory);

    const ds = loadDatasetFromDir(dir);
    expect(ids(ds.listDestinations())).toEqual(['beijing', 'hangzhou']);
    expect(ids(ds.searchHotels({ city: '杭州' }))).toEqual(['hz-hotel-a']);
    expect(ids(ds.searchAttractions({ city: '杭州' }))).toEqual(['hz-westlake']);
    expect(ds.stationsInCity('杭州').map((s) => s.id)).toEqual(['hz-east']);
  });

  it('记录每段数据来自哪个文件', () => {
    const dir = newDir();
    const { top } = writeSplit(dir);
    const { sources } = readDatasetDirWithSources(dir);
    expect(sources.filter((s) => s.key === 'stations')).toEqual([
      { key: 'stations', file: 'stations.json', start: 0, count: top.stations.length },
      { key: 'stations', file: 'hangzhou/stations.json', start: top.stations.length, count: 1 },
    ]);
    expect(sources.filter((s) => s.key === 'demoStory')).toEqual([]);
  });

  it('子目录按名称顺序读取，跳过以 . 开头的目录和非 JSON 文件', () => {
    const dir = newDir();
    const top = makeRawDataset();
    writeFiles(dir, top);
    const preset = (id: string) => ({ id, scene: 'any', label: id.slice(0, 8), template: '您好，请帮帮我们。' });
    writeFiles(join(dir, 'b-more'), { helpPresets: [preset('b1')] });
    writeFiles(join(dir, 'a-more'), { helpPresets: [preset('a1'), preset('a2')] });
    writeFiles(join(dir, '.cache'), { helpPresets: [preset('hidden')] });
    writeFileSync(join(dir, 'a-more', 'README.md'), '说明文件不会被读取', 'utf8');
    expect(ids(readDatasetDir(dir).helpPresets)).toEqual([...ids(top.helpPresets), 'a1', 'a2', 'b1']);
  });

  it('顶层文件仍然必须齐全，子目录中的同名文件不能代替', () => {
    const dir = newDir();
    const top = makeRawDataset();
    writeFiles(dir, top);
    rmSync(join(dir, 'faq.json'));
    writeFiles(join(dir, 'hangzhou'), { faq: top.faq });
    expect(() => readDatasetDir(dir)).toThrow(/缺少文件：faq\.json/);
  });

  it('子目录的 JSON 不合法、不是数组、文件名不认识或放了 demo-story.json 时指出子目录和文件', () => {
    const dir = newDir();
    writeFiles(dir, makeRawDataset());
    const hz = join(dir, 'hangzhou');
    mkdirSync(hz);
    writeFileSync(join(hz, 'trains.json'), '[{ oops', 'utf8');
    writeFileSync(join(hz, 'stations.json'), JSON.stringify({ id: 'hz-east' }), 'utf8');
    writeFileSync(join(hz, 'train.json'), '[]', 'utf8');
    writeFileSync(join(hz, 'demo-story.json'), '{}', 'utf8');
    const read = () => readDatasetDir(dir);
    expect(read).toThrow(/hangzhou\/trains\.json 不是合法的 JSON/);
    expect(read).toThrow(/hangzhou\/stations\.json 应为 JSON 数组/);
    expect(read).toThrow(/hangzhou\/train\.json 不是演示数据文件/);
    expect(read).toThrow(/hangzhou\/demo-story\.json：demo-story\.json 只能放在数据目录顶层/);
  });
});

describe('loadDatasetFromDir 校验错误指出子目录中的文件', () => {
  it('子目录中的数据格式不对时，报出子目录的文件和文件内的序号', () => {
    const dir = newDir();
    const top = makeRawDataset();
    writeFiles(dir, top);
    const bad = { ...structuredClone(top.trains[0]!), id: 'G7001', durationMin: 1 };
    writeFiles(join(dir, 'hangzhou'), { trains: [structuredClone(top.trains[1]!), bad].map((t, i) => ({ ...t, id: `G700${i}` })) });
    const issues = validationIssues(dir);
    expect(issues).toContainEqual(expect.objectContaining({ file: 'hangzhou/trains.json', index: 1, id: 'G7001', field: 'durationMin' }));
  });

  it('跨文件编号重复时，两边都换成具体文件', () => {
    const dir = newDir();
    const top = makeRawDataset();
    writeFiles(dir, top);
    // 顶层 faq.json 的第 2 条是 faq-leave
    expect(top.faq[1]!.id).toBe('faq-leave');
    writeFiles(join(dir, 'hangzhou'), { faq: [{ ...top.faq[1]!, label: '几点出门？' }] });
    const issues = validationIssues(dir);
    expect(issues).toEqual([
      expect.objectContaining({ file: 'hangzhou/faq.json', index: 0, id: 'faq-leave', message: '编号 faq-leave 与 faq.json 第 2 条重复' }),
    ]);
  });

  it('子目录引用顶层的站点和片区可以通过校验，引用不存在的站点时指出子目录的文件', () => {
    const dir = newDir();
    writeSplit(dir);
    const extraTrain = { ...structuredClone(makeRawDataset().trains[0]!), id: 'G7100', toStationId: 'hz-east' };
    writeFiles(join(dir, 'hangzhou'), { trains: [extraTrain] });
    // 子目录中的 trains.json 引用了另一个子目录文件（hangzhou/stations.json）中的车站
    expect(loadDatasetFromDir(dir).getTrain('G7100')?.toStationId).toBe('hz-east');

    writeFiles(join(dir, 'hangzhou'), { trains: [{ ...extraTrain, toStationId: 'nowhere' }] });
    expect(validationIssues(dir)).toContainEqual(
      expect.objectContaining({ file: 'hangzhou/trains.json', index: 0, field: 'toStationId', message: expect.stringContaining('nowhere') }),
    );
  });
});
