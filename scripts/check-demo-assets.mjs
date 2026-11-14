// 预置图片属于应用必需的演示素材；在启动、构建和打包前检查，避免缺图仍发布成功。
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const groups = ['photos', 'memory'];
const safeImageName = /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}\.(jpe?g|png|webp)$/i;

export function checkDemoAssets(root) {
  const errors = [];
  const counts = {};
  for (const group of groups) {
    const dir = join(root, 'server', 'data', group);
    const manifest = `${group}.json`;
    let entries;
    try {
      entries = JSON.parse(readFileSync(join(dir, manifest), 'utf8').replace(/^\uFEFF/, ''));
      if (!Array.isArray(entries) || entries.length === 0) throw new Error('清单必须包含至少一张图片');
    } catch (error) {
      errors.push(`server/data/${group}/${manifest}：${error.message}`);
      continue;
    }
    counts[group] = entries.length;
    const ids = new Set();
    for (const entry of entries) {
      const label = `server/data/${group}/${entry?.file ?? '未知图片'}`;
      if (!entry?.id || ids.has(entry.id)) errors.push(`${label}：图片编号缺失或重复`);
      ids.add(entry?.id);
      if (typeof entry?.file !== 'string' || !safeImageName.test(entry.file) || entry.file.includes('..')) {
        errors.push(`${label}：图片文件名不合法`);
        continue;
      }
      try {
        const stat = statSync(join(dir, entry.file));
        if (!stat.isFile() || stat.size === 0) throw new Error('图片为空或不是文件');
      } catch {
        errors.push(`${label}：图片缺失或为空`);
      }
      for (const key of ['title', 'source', 'author', 'license', 'licenseUrl']) {
        if (typeof entry[key] !== 'string' || !entry[key].trim()) errors.push(`${label}：缺少 ${key}`);
      }
    }
    try {
      if (!readFileSync(join(dir, 'CREDITS.md'), 'utf8').trim()) throw new Error('empty');
    } catch {
      errors.push(`server/data/${group}/CREDITS.md：缺少素材署名说明`);
    }
  }
  if (errors.length) throw new Error(`演示图片不完整，请恢复 server/data 下的素材后重试：\n${errors.map((e) => `- ${e}`).join('\n')}`);
  return counts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const counts = checkDemoAssets(fileURLToPath(new URL('..', import.meta.url)));
    console.log(`演示图片检查通过：拍照问路 ${counts.photos} 张，回忆短片 ${counts.memory} 张。`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
