// 临时检查脚本（不纳入 vitest）：实际调用微软在线语音合成和本地 SenseVoice 识别。
// 用法：npx tsx scripts/dev/check-speech.ts
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../../server/config';
import { createSpeechService, type Dialect } from '../../server/speech/index';

const loaded = loadConfig();
const speech = createSpeechService(loaded, {
  onCall: (r) => console.log(`  [调用记录] ${r.feature} ${r.provider} ${r.model} ${r.ms}ms ${r.ok ? '成功' : '失败：' + r.error}`),
});
console.log('语音配置', speech.describe());

let failed = false;

const samples: { text: string; dialect: Dialect }[] = [
  { text: '听朝九点出门，记住带身份证同降压药。', dialect: 'yue' },
  { text: '您好，请问接站专车在哪里上车？', dialect: 'cmn' },
];

console.log('\n== 语音合成 ==');
for (const s of samples) {
  const startedAt = Date.now();
  try {
    const r = await speech.synthesize(s.text, s.dialect);
    if (r.handledByBrowser) {
      console.log(`  ${s.dialect} 由浏览器朗读（${r.lang}，rate ${r.rate}）`);
      continue;
    }
    const head = readFileSync(r.file).subarray(0, 3);
    // MP3 文件以帧同步字（11 个 1）或 ID3 标签开头
    const isMp3 = (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) || head.toString('latin1') === 'ID3';
    if (!isMp3) failed = true;
    console.log(
      `  ${s.dialect}「${s.text}」→ ${r.file}\n    ${r.cached ? '命中缓存' : '新合成'}，耗时 ${Date.now() - startedAt}ms，` +
        `大小 ${statSync(r.file).size} 字节，${isMp3 ? 'MP3 文件头正常' : 'MP3 文件头不对'}，地址 ${r.url}`,
    );
  } catch (err) {
    failed = true;
    console.error(`  ${s.dialect} 合成失败：${(err as Error).message}`);
  }
}

console.log('\n== 语音识别 ==');
const modelDir = join(loaded.app.rootDir, 'models', 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8');
const loadStartedAt = Date.now();
try {
  await speech.warmup();
  console.log(`  模型加载耗时 ${Date.now() - loadStartedAt}ms`);
} catch (err) {
  failed = true;
  console.error(`  模型加载失败：${(err as Error).message}`);
}
for (const name of ['yue.wav', 'zh.wav']) {
  try {
    const wav = new Uint8Array(readFileSync(join(modelDir, 'test_wavs', name)));
    const r = await speech.transcribe(wav);
    if (r.handledByBrowser) {
      console.log(`  ${name} 由浏览器识别（${r.recognitionLang}）`);
      continue;
    }
    console.log(`  ${name}：「${r.text}」 语言 ${r.lang || '未知'}，耗时 ${r.ms}ms`);
  } catch (err) {
    failed = true;
    console.error(`  ${name} 识别失败：${(err as Error).message}`);
  }
}

process.exitCode = failed ? 1 : 0;
