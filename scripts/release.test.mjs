// scripts/release.mjs 的纯函数：参数、时间戳、.env 取值、文件筛选和密钥扫描
import { describe, expect, it } from 'vitest';
import {
  asrModelName,
  createSecretScanner,
  DEFAULT_SENSEVOICE_MODEL,
  findShasum,
  formatStamp,
  isAsrSidecarFile,
  isDatasetFile,
  isLocalAsrUrl,
  isSecretLikeFile,
  parseArgs,
  readEnvValue,
  sanitizeEnvExample,
  toLf,
} from './release.mjs';

describe('parseArgs', () => {
  it('默认带 Node.js，--no-node 关闭，不认识的参数报错', () => {
    expect(parseArgs([])).toEqual({ withNode: true, help: false });
    expect(parseArgs(['--no-node']).withNode).toBe(false);
    expect(parseArgs(['--no-node', '--with-node']).withNode).toBe(true);
    expect(() => parseArgs(['--fast'])).toThrow('--fast');
  });
});

describe('formatStamp', () => {
  it('本地时间 yyyyMMdd-HHmm，补零', () => {
    expect(formatStamp(new Date(2026, 0, 5, 7, 3))).toBe('20260105-0703');
    expect(formatStamp(new Date(2026, 9, 24, 21, 45))).toBe('20261024-2145');
  });
});

describe('readEnvValue', () => {
  it('支持 BOM、CRLF、export、引号和行内注释；以最后一次为准；没有时返回空字符串', () => {
    const text = '\uFEFF# 注释\r\nOPENAI_API_KEY=first\r\nexport OPENAI_API_KEY=sk-abc123 # 行内注释\r\nOTHER="x"\r\n';
    expect(readEnvValue(text, 'OPENAI_API_KEY')).toBe('sk-abc123');
    expect(readEnvValue('OPENAI_API_KEY="sk with # hash"', 'OPENAI_API_KEY')).toBe('sk with # hash');
    expect(readEnvValue("OPENAI_API_KEY='sk-single'", 'OPENAI_API_KEY')).toBe('sk-single');
    expect(readEnvValue('OPENAI_API_KEY=', 'OPENAI_API_KEY')).toBe('');
    expect(readEnvValue('OTHER=1', 'OPENAI_API_KEY')).toBe('');
  });
});

describe('sanitizeEnvExample', () => {
  it('清空 OPENAI_API_KEY 的值，其他行不变', () => {
    const text = '# 密钥\nOPENAI_API_KEY=sk-real\nHTTP_PORT=8080\n  export OPENAI_API_KEY = "x"\n';
    expect(sanitizeEnvExample(text)).toBe('# 密钥\nOPENAI_API_KEY=\nHTTP_PORT=8080\n  export OPENAI_API_KEY =\n');
  });
});

describe('文件筛选', () => {
  it('config/ 里跳过 .env 和证书私钥，保留 .env.example 和普通配置', () => {
    expect(isSecretLikeFile('models.json')).toBe(false);
    expect(isSecretLikeFile('.env.example')).toBe(false);
    expect(isSecretLikeFile('.env')).toBe(true);
    expect(isSecretLikeFile('sub/.env.local')).toBe(true);
    expect(isSecretLikeFile('certs/server.key')).toBe(true);
    expect(isSecretLikeFile('tls\\server.PEM')).toBe(true);
  });

  it('演示数据带 JSON，以及 photos/ 下的预置照片和署名文件', () => {
    expect(isDatasetFile('trains.json')).toBe(true);
    expect(isDatasetFile('hangzhou/hotels.json')).toBe(true);
    expect(isDatasetFile('.gitkeep')).toBe(false);
    expect(isDatasetFile('photos/photos.json')).toBe(true);
    expect(isDatasetFile('photos/bj-west-north-exit-2.jpg')).toBe(true);
    expect(isDatasetFile('photos/a.JPEG')).toBe(true);
    expect(isDatasetFile('photos/b.png')).toBe(true);
    expect(isDatasetFile('photos/c.webp')).toBe(true);
    expect(isDatasetFile('photos/CREDITS.md')).toBe(true);
    expect(isDatasetFile('photos\\CREDITS.md')).toBe(true);
    // photos/ 以外的图片、photos/ 下的其他文件和子目录都不带
    expect(isDatasetFile('hangzhou/a.jpg')).toBe(false);
    expect(isDatasetFile('a.jpg')).toBe(false);
    expect(isDatasetFile('photos/notes.txt')).toBe(false);
    expect(isDatasetFile('photos/raw/a.jpg')).toBe(false);
  });

  it('回忆短片的预置照片 memory/ 同样带图片、memory.json 和署名文件', () => {
    expect(isDatasetFile('memory/memory.json')).toBe(true);
    expect(isDatasetFile('memory/palace-supreme-harmony.jpg')).toBe(true);
    expect(isDatasetFile('memory\\temple-of-heaven.jpg')).toBe(true);
    expect(isDatasetFile('memory/CREDITS.md')).toBe(true);
    expect(isDatasetFile('memory/notes.txt')).toBe(false);
    expect(isDatasetFile('memory/raw/a.jpg')).toBe(false);
    expect(isDatasetFile('memories/a.jpg')).toBe(false);
  });

  it('语音识别小服务只带本目录下的 .py、.sh、.txt', () => {
    expect(isAsrSidecarFile('server.py')).toBe(true);
    expect(isAsrSidecarFile('run.sh')).toBe(true);
    expect(isAsrSidecarFile('requirements.txt')).toBe(true);
    expect(isAsrSidecarFile('test_server.py')).toBe(true);
    expect(isAsrSidecarFile('server.cpython-311.pyc')).toBe(false);
    expect(isAsrSidecarFile('__pycache__/server.py')).toBe(false);
    expect(isAsrSidecarFile('.env')).toBe(false);
  });

  it('toLf 把 CRLF 和单独的 CR 都转换为 LF', () => {
    expect(toLf('a\r\nb\rc\n')).toBe('a\nb\nc\n');
  });
});

describe('asrModelName', () => {
  it('sensevoice 带配置的模型；custom-http 指向本机小服务时带默认模型；其他不带', () => {
    expect(asrModelName(undefined)).toBe(DEFAULT_SENSEVOICE_MODEL);
    expect(asrModelName({ provider: 'sensevoice' })).toBe(DEFAULT_SENSEVOICE_MODEL);
    expect(asrModelName({ provider: 'sensevoice', model: 'other-model' })).toBe('other-model');
    expect(asrModelName({ provider: 'custom-http', options: { url: 'http://127.0.0.1:18300/asr' } })).toBe(DEFAULT_SENSEVOICE_MODEL);
    expect(asrModelName({ provider: 'custom-http', options: { url: 'http://localhost:9000/asr' } })).toBe(DEFAULT_SENSEVOICE_MODEL);
    expect(asrModelName({ provider: 'custom-http', options: { url: 'http://10.0.0.8/asr' } })).toBeUndefined();
    expect(asrModelName({ provider: 'custom-http' })).toBeUndefined();
    expect(asrModelName({ provider: 'browser' })).toBeUndefined();
  });

  it('isLocalAsrUrl 只认 127.0.0.1 和 localhost', () => {
    expect(isLocalAsrUrl('http://127.0.0.1:18300/asr')).toBe(true);
    expect(isLocalAsrUrl('http://localhost/asr')).toBe(true);
    expect(isLocalAsrUrl('http://127.0.0.1.example.com/asr')).toBe(false);
    expect(isLocalAsrUrl('not a url')).toBe(false);
    expect(isLocalAsrUrl(undefined)).toBe(false);
  });
});

describe('createSecretScanner', () => {
  const secret = 'sk-0123456789abcdef';

  it('密钥落在任意分块边界上都能找到', () => {
    const data = Buffer.from(`前缀内容 ${secret} 后缀`, 'utf8');
    for (let cut = 0; cut <= data.length; cut++) {
      const s = createSecretScanner(secret);
      const first = s.push(data.subarray(0, cut));
      const second = s.push(data.subarray(cut));
      expect(first || second).toBe(true);
    }
  });

  it('逐字节喂入也能找到；不含密钥时不误报', () => {
    const s = createSecretScanner(secret);
    let found = false;
    for (const b of Buffer.from(`xx${secret}yy`)) found = s.push(Buffer.from([b])) || found;
    expect(found).toBe(true);

    const clean = createSecretScanner(secret);
    expect(clean.push(Buffer.from('sk-0123456789abcde'))).toBe(false);
    expect(clean.push(Buffer.from('F 大小写不同'))).toBe(false);
  });
});

describe('findShasum', () => {
  it('按文件名取 SHA-256', () => {
    const a = 'a'.repeat(64);
    const b = 'B'.repeat(64);
    const text = `${a}  node-v22.22.0-linux-x64.tar.gz\n${b}  node-v22.22.0-linux-x64.tar.xz\n`;
    expect(findShasum(text, 'node-v22.22.0-linux-x64.tar.xz')).toBe('b'.repeat(64));
    expect(findShasum(text, 'node-v22.22.0-win-x64.zip')).toBeUndefined();
  });
});
