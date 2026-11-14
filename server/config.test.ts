import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FEATURES,
  DEFAULT_OPENAI_BASE_URL,
  describeConfig,
  FEATURE_KEYS,
  parseEnv,
  parseModelsConfig,
  resolveAppConfig,
} from './config';

describe('parseEnv', () => {
  it('解析常见的键值对，忽略空行和注释', () => {
    const text = [
      '# 中转站',
      'OPENAI_BASE_URL=http://sub2api.chitucao.top/v1',
      '',
      'OPENAI_API_KEY=sk-test',
      '   # 缩进的注释',
      'HTTP_PORT = 9090',
    ].join('\n');
    expect(parseEnv(text)).toEqual({
      OPENAI_BASE_URL: 'http://sub2api.chitucao.top/v1',
      OPENAI_API_KEY: 'sk-test',
      HTTP_PORT: '9090',
    });
  });

  it('支持 CRLF、BOM、export 前缀和行内注释', () => {
    const text = '\uFEFFexport A=1\r\nB=hello # 注释\r\nC=a#b\r\n';
    expect(parseEnv(text)).toEqual({ A: '1', B: 'hello', C: 'a#b' });
  });

  it('支持单双引号；双引号内处理转义，单引号内原样保留', () => {
    const text = [
      'D="line1\\nline2" # 注释',
      "S='raw\\n # not comment'",
      'Q="say \\"hi\\""',
      'E=',
      'U="未闭合',
    ].join('\n');
    expect(parseEnv(text)).toEqual({
      D: 'line1\nline2',
      S: 'raw\\n # not comment',
      Q: 'say "hi"',
      E: '',
      U: '"未闭合',
    });
  });

  it('忽略没有等号或键名不合法的行，同名键以最后一次为准', () => {
    const text = ['JUST_TEXT', '=novalue', '1BAD=x', 'K=first', 'K=second'].join('\n');
    expect(parseEnv(text)).toEqual({ K: 'second' });
  });
});

describe('resolveAppConfig', () => {
  const root = resolve('/tmp/xiaoxing-root');

  it('未设置时使用默认值', () => {
    const cfg = resolveAppConfig({}, root);
    expect(cfg.openaiBaseUrl).toBe(DEFAULT_OPENAI_BASE_URL);
    expect(cfg.openaiApiKey).toBe('');
    expect(cfg.httpPort).toBe(8080);
    expect(cfg.httpsPort).toBe(8443);
    expect(cfg.dataDir).toBe(resolve(root, 'data'));
    expect(cfg.modelsConfigPath).toBe(resolve(root, 'config/models.json'));
  });

  it('读取端口和地址，去掉地址末尾的斜杠', () => {
    const cfg = resolveAppConfig(
      { OPENAI_BASE_URL: 'http://relay.example/v1/', HTTP_PORT: '3000', HTTPS_PORT: '3443', DATA_DIR: 'runtime' },
      root,
    );
    expect(cfg.openaiBaseUrl).toBe('http://relay.example/v1');
    expect(cfg.httpPort).toBe(3000);
    expect(cfg.httpsPort).toBe(3443);
    expect(cfg.dataDir).toBe(resolve(root, 'runtime'));
  });

  it('端口不合法时报错', () => {
    expect(() => resolveAppConfig({ HTTP_PORT: 'abc' }, root)).toThrow(/HTTP_PORT/);
    expect(() => resolveAppConfig({ HTTPS_PORT: '70000' }, root)).toThrow(/HTTPS_PORT/);
  });

  it('日志描述中不包含密钥', () => {
    const cfg = resolveAppConfig({ OPENAI_API_KEY: 'sk-secret-value' }, root);
    expect(JSON.stringify(describeConfig(cfg))).not.toContain('sk-secret-value');
  });
});

describe('parseModelsConfig', () => {
  it('仓库中的 config/models.json 合法，并配置了全部功能', () => {
    const text = readFileSync(fileURLToPath(new URL('../config/models.json', import.meta.url)), 'utf8');
    const cfg = parseModelsConfig(text);
    for (const key of FEATURE_KEYS) expect(cfg.features[key]).toBeDefined();
    expect(cfg.features.planner?.model).toBe('gpt-6.1-sol');
    expect(cfg.features.dialect?.reasoningEffort).toBe('low');
    expect(cfg.features.asr?.provider).toBe('sensevoice');
    expect(cfg.features.tts?.voices?.yue).toBe('zh-HK-HiuGaaiNeural');
    expect(cfg.features.image?.model).toBe('gpt-image-2');
  });

  it('内置默认值覆盖全部功能', () => {
    expect(Object.keys(DEFAULT_FEATURES).sort()).toEqual([...FEATURE_KEYS].sort());
  });

  it('未写 api 时默认使用 responses', () => {
    const cfg = parseModelsConfig('{"features":{"elderQa":{"model":"m1"}}}');
    expect(cfg.features.elderQa).toEqual({ model: 'm1', api: 'responses' });
  });

  it('JSON 不合法或字段不合法时报错', () => {
    expect(() => parseModelsConfig('{oops')).toThrow(/JSON/);
    expect(() => parseModelsConfig('{"features":{"planner":{"model":"m","api":"grpc"}}}')).toThrow(/格式不正确/);
    expect(() => parseModelsConfig('{"features":{"unknown":{}}}')).toThrow(/格式不正确/);
  });
});
