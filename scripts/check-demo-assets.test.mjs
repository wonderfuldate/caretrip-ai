import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkDemoAssets } from './check-demo-assets.mjs';

let root;
afterEach(() => root && rmSync(root, { recursive: true, force: true }));

function fixture() {
  root = mkdtempSync(join(tmpdir(), 'xiaoxing-assets-'));
  for (const name of ['photos', 'memory']) {
    const dir = join(root, 'server/data', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.json`), JSON.stringify([{
      id: 'demo', file: 'demo.jpg', title: '测试素材', source: 'https://example.com/demo',
      author: 'Test', license: 'CC0', licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
    }]));
    writeFileSync(join(dir, 'demo.jpg'), new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    writeFileSync(join(dir, 'CREDITS.md'), '测试素材署名');
  }
  return root;
}

describe('演示图片发布检查', () => {
  it('完整素材能通过', () => {
    expect(checkDemoAssets(fixture())).toEqual({ photos: 1, memory: 1 });
  });
  it('缺少照片清单和回忆图片时，列出两处具体路径', () => {
    fixture();
    rmSync(join(root, 'server/data/photos/photos.json'));
    rmSync(join(root, 'server/data/memory/demo.jpg'));
    expect(() => checkDemoAssets(root)).toThrow(/photos\/photos.json[\s\S]*memory\/demo.jpg/);
  });
  it('空清单不能把丢失的功能当作合法发布', () => {
    fixture();
    writeFileSync(join(root, 'server/data/photos/photos.json'), '[]');
    expect(() => checkDemoAssets(root)).toThrow('清单必须包含至少一张图片');
  });
  it('素材缺少署名时阻止打包', () => {
    fixture();
    rmSync(join(root, 'server/data/memory/CREDITS.md'));
    expect(() => checkDemoAssets(root)).toThrow('memory/CREDITS.md');
  });
});
