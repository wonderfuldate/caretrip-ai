import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDataset, DATASET_FILES, DatasetValidationError, describeIssue, loadDatasetFromDir, type DatasetIssue } from './index';
import { makeRawDataset } from './test-fixture';

/** 期望校验失败，返回全部问题 */
function issuesOf(raw: unknown): DatasetIssue[] {
  try {
    createDataset(raw);
  } catch (err) {
    expect(err).toBeInstanceOf(DatasetValidationError);
    return (err as DatasetValidationError).issues;
  }
  throw new Error('期望校验失败，但通过了');
}

// 测试中需要写入不合法的数据，绕过类型检查
type Loose = Record<string, any>;
const loose = () => makeRawDataset() as unknown as Loose;

describe('数据集校验', () => {
  it('样例数据通过校验，并补上默认值', () => {
    const ds = createDataset(makeRawDataset());
    const g80 = ds.getTrain('G80')!;
    expect(g80.arriveDayOffset).toBe(0);
    expect(g80.runDays).toBe('daily');
    expect(ds.getTrain('D910')!.arriveDayOffset).toBe(1);
    expect(ds.getService('bjw-car')!.car!.freeWaitMin).toBe(60);
    expect(ds.getHotel('bj-hotel-a')!.checkInTime).toBe('14:00');
    expect(ds.getRoomType('bj-hotel-a', 'std')!.available).toBe(true);
  });

  it('历时与时刻不一致时指出文件、条目和字段', () => {
    const raw = loose();
    raw.trains[0].durationMin = 400;
    const [issue] = issuesOf(raw);
    expect(issue).toMatchObject({ file: 'trains.json', index: 0, id: 'G80', field: 'durationMin' });
    expect(issue!.message).toContain('458');
    expect(describeIssue(issue!)).toBe(`trains.json 第 1 条（id=G80） 的 durationMin：${issue!.message}`);
  });

  it('跨天到达却没有设置 arriveDayOffset 时报错', () => {
    const raw = loose();
    delete raw.trains[3].arriveDayOffset;
    expect(issuesOf(raw)[0]).toMatchObject({ file: 'trains.json', id: 'D910', field: 'arriveDayOffset' });
  });

  it('格式错误用中文说明，并指出嵌套字段', () => {
    const raw = loose();
    raw.hotels[1].roomTypes[0].price = '550';
    raw.trains[1].seatClasses[0].aisleSeats = ['X'];
    const issues = issuesOf(raw);
    expect(issues).toContainEqual(expect.objectContaining({ file: 'hotels.json', id: 'bj-hotel-b', field: 'roomTypes[0].price' }));
    expect(issues).toContainEqual(
      expect.objectContaining({ file: 'trains.json', id: 'G334', field: 'seatClasses[0].aisleSeats[0]', message: '座位字母应为 A～F 之一' }),
    );
    expect(issues.find((i) => i.file === 'hotels.json')!.message).toMatch(/期望/);
  });

  it('写错字段名时报错', () => {
    const raw = loose();
    raw.attractions[0].closedWeekday = [1];
    const [issue] = issuesOf(raw);
    expect(issue).toMatchObject({ file: 'attractions.json', id: 'bj-palace-museum' });
    expect(issue!.message).toContain('closedWeekday');
  });

  it('文件缺少整个字段时指出文件', () => {
    const raw = loose();
    delete raw.weather;
    expect(issuesOf(raw)[0]).toMatchObject({ file: 'weather.json', field: '' });
  });
});

describe('交叉引用校验', () => {
  it('车次引用的车站不存在', () => {
    const raw = loose();
    raw.trains[0].toStationId = 'bj-wes';
    const [issue] = issuesOf(raw);
    expect(issue).toMatchObject({ file: 'trains.json', index: 0, id: 'G80', field: 'toStationId' });
    expect(issue!.message).toContain('站点 bj-wes 不存在');
  });

  it('车次引用了机场', () => {
    const raw = loose();
    raw.trains[0].fromStationId = 'can';
    expect(issuesOf(raw)[0]!.message).toContain('这里需要高铁站');
  });

  it('航班引用了高铁站', () => {
    const raw = loose();
    raw.flights[0].toAirportId = 'gz-south';
    expect(issuesOf(raw)[0]).toMatchObject({ file: 'flights.json', id: 'CZ3110', field: 'toAirportId' });
  });

  it('服务引用的站点不存在', () => {
    const raw = loose();
    raw.services[1].stationId = 'nowhere';
    expect(issuesOf(raw)[0]).toMatchObject({ file: 'services.json', id: 'bjw-car', field: 'stationId' });
  });

  it('编号重复', () => {
    const raw = loose();
    raw.attractions[1].id = 'bj-palace-museum';
    const [issue] = issuesOf(raw);
    expect(issue).toMatchObject({ file: 'attractions.json', index: 1, field: 'id' });
    expect(issue!.message).toContain('与第 1 条重复');
  });

  it('房型编号在同一家酒店内重复', () => {
    const raw = loose();
    raw.hotels[0].roomTypes[1].id = 'std';
    expect(issuesOf(raw)[0]).toMatchObject({ file: 'hotels.json', id: 'bj-hotel-a', field: 'roomTypes[1].id' });
  });

  it('酒店片区属于其他城市', () => {
    const raw = loose();
    raw.hotels[3].areaId = 'bj-qianmen';
    const [issue] = issuesOf(raw);
    expect(issue).toMatchObject({ file: 'hotels.json', id: 'hz-hotel-a', field: 'areaId' });
    expect(issue!.message).toContain('属于北京');
  });

  it('景点交通建议引用的片区不存在', () => {
    const raw = loose();
    raw.attractions[0].transport[0].fromAreaId = 'bj-nowhere';
    expect(issuesOf(raw)[0]).toMatchObject({ file: 'attractions.json', field: 'transport[0].fromAreaId' });
  });

  it('目的地引用的车站在其他城市', () => {
    const raw = loose();
    raw.destinations[1].railStationIds = ['bj-west'];
    expect(issuesOf(raw)[0]).toMatchObject({ file: 'destinations.json', id: 'hangzhou', field: 'railStationIds[0]' });
  });

  it('缺少套餐', () => {
    const raw = loose();
    raw.packages = raw.packages.slice(0, 1);
    expect(issuesOf(raw)[0]).toMatchObject({ file: 'packages.json', message: '缺少套餐 visit' });
  });

  it('陪行步骤提示与站点类型不符', () => {
    const raw = loose();
    delete raw.stations[0].stepHints.gate;
    raw.stations[3].stepHints.enter = '进站';
    const issues = issuesOf(raw);
    expect(issues).toContainEqual(expect.objectContaining({ file: 'stations.json', id: 'gz-south', message: '缺少步骤 gate' }));
    expect(issues).toContainEqual(expect.objectContaining({ file: 'stations.json', id: 'can', message: '机场不应有步骤 enter' }));
  });

  it('模板中有不认识的占位符', () => {
    const raw = loose();
    raw.helpPresets[0].template = '请问 {trainNumber} 在哪里检票？';
    const [issue] = issuesOf(raw);
    expect(issue).toMatchObject({ file: 'help-presets.json', id: 'rail-gate', field: 'template' });
    expect(issue!.message).toContain('{trainNumber}');
  });

  it('接站专车必须有车辆信息', () => {
    const raw = loose();
    delete raw.services[1].car;
    expect(issuesOf(raw)[0]).toMatchObject({ file: 'services.json', id: 'bjw-car', field: 'car' });
  });

  it('演示故事中主联系人不止一位', () => {
    const raw = loose();
    raw.demoStory.request.elders[1].isPrimary = true;
    expect(issuesOf(raw)[0]).toMatchObject({ file: 'demo-story.json', field: 'request.elders' });
  });

  it('演示故事的目的地不是预置目的地', () => {
    const raw = loose();
    raw.demoStory.request.destination = '上海';
    expect(issuesOf(raw)[0]).toMatchObject({ file: 'demo-story.json', field: 'request.destination' });
  });
});

describe('载入后的数据不可修改', () => {
  it('数据被深度冻结，原始输入不受影响', () => {
    const raw = makeRawDataset();
    const ds = createDataset(raw);
    expect(() => {
      (ds.getTrain('G80')!.seatClasses as unknown[]).push({});
    }).toThrow(TypeError);
    expect(() => {
      (ds.data.hotels[0] as { name: string }).name = '改名';
    }).toThrow(TypeError);
    expect('arriveDayOffset' in raw.trains[0]!).toBe(false);
    expect(Object.isFrozen(raw.trains[0])).toBe(false);
  });
});

describe('loadDatasetFromDir', () => {
  const root = mkdtempSync(join(tmpdir(), 'xiaoxing-dataset-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const writeAll = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    const raw = makeRawDataset() as Record<string, unknown>;
    for (const [key, file] of Object.entries(DATASET_FILES)) {
      writeFileSync(join(dir, file), `\uFEFF${JSON.stringify(raw[key], null, 2)}`, 'utf8');
    }
  };

  it('读取全部文件并校验通过（允许 UTF-8 BOM）', () => {
    const dir = join(root, 'ok');
    writeAll(dir);
    const ds = loadDatasetFromDir(dir);
    expect(ds.getTrain('G80')?.fromStationId).toBe('gz-south');
    expect(ds.getDemoStory().request.elders).toHaveLength(2);
  });

  it('文件缺失时列出缺少的文件', () => {
    const dir = join(root, 'missing');
    writeAll(dir);
    rmSync(join(dir, 'faq.json'));
    rmSync(join(dir, 'help-presets.json'));
    expect(() => loadDatasetFromDir(dir)).toThrow(/缺少文件：help-presets\.json、faq\.json/);
  });

  it('JSON 不合法时指出文件', () => {
    const dir = join(root, 'bad-json');
    writeAll(dir);
    writeFileSync(join(dir, 'trains.json'), '[{ oops', 'utf8');
    expect(() => loadDatasetFromDir(dir)).toThrow(/trains\.json 不是合法的 JSON/);
  });

  it('内容不合法时抛出 DatasetValidationError', () => {
    const dir = join(root, 'bad-data');
    writeAll(dir);
    writeFileSync(join(dir, 'services.json'), JSON.stringify([{ id: 'x' }]), 'utf8');
    expect(() => loadDatasetFromDir(dir)).toThrow(DatasetValidationError);
  });
});
