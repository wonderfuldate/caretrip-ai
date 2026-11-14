import { describe, expect, it } from 'vitest';
import { DEFAULT_FEATURES, FEATURE_KEYS, parseModelsConfig } from '../config';
import { resolveModel } from './resolve';

describe('resolveModel', () => {
  it('没有配置和临时选择时使用内置默认值', () => {
    expect(resolveModel('planner')).toEqual({
      feature: 'planner',
      kind: 'text',
      model: DEFAULT_FEATURES.planner.model,
      api: 'responses',
      stream: true,
      timeoutMs: 60_000,
      source: 'default',
      available: undefined,
    });
    const dialect = resolveModel('dialect');
    expect(dialect.reasoningEffort).toBe('low');
    expect(dialect.timeoutMs).toBe(20_000);
    expect(dialect.stream).toBe(false);
  });

  it('配置文件按功能整体替换默认值', () => {
    const config = parseModelsConfig('{"features":{"elderQa":{"model":"m-config","api":"chat","timeoutMs":5000}}}').features;
    const r = resolveModel('elderQa', { config });
    expect(r).toMatchObject({ model: 'm-config', api: 'chat', timeoutMs: 5000, source: 'config', stream: false });
    expect(r.reasoningEffort).toBeUndefined();
    // 配置里没写的功能仍用默认值
    expect(resolveModel('helpCard', { config }).source).toBe('default');
  });

  it('临时选择优先，只替换模型，其他设置沿用配置文件', () => {
    const config = parseModelsConfig('{"features":{"elderQa":{"model":"m-config","api":"chat"}}}').features;
    const r = resolveModel('elderQa', { config, overrides: { elderQa: ' m-over ' } });
    expect(r).toMatchObject({ model: 'm-over', api: 'chat', source: 'override' });
    // 空白的临时选择忽略
    expect(resolveModel('elderQa', { config, overrides: { elderQa: '  ' } }).source).toBe('config');
  });

  it('按可用模型列表标记 available', () => {
    expect(resolveModel('planner', { availableModels: ['gpt-6.1-sol'] }).available).toBe(true);
    expect(resolveModel('planner', { availableModels: ['other'] }).available).toBe(false);
    expect(resolveModel('planner', { overrides: { planner: 'other' }, availableModels: ['other'] }).available).toBe(true);
    expect(resolveModel('image', { availableModels: [] })).toMatchObject({ kind: 'image', api: 'images', available: false, timeoutMs: 120_000 });
  });

  it('asr 和 tts 解析出提供方，临时选择只接受合法的提供方', () => {
    expect(resolveModel('asr')).toMatchObject({ kind: 'asr', provider: 'sensevoice', model: DEFAULT_FEATURES.asr.model, source: 'default' });
    const over = resolveModel('asr', { overrides: { asr: 'browser' }, availableModels: ['x'] });
    expect(over).toMatchObject({ provider: 'browser', source: 'override', available: undefined });
    expect(over.model).toBeUndefined();
    const config = parseModelsConfig('{"features":{"tts":{"provider":"custom-http"}}}').features;
    expect(resolveModel('tts', { config, overrides: { tts: 'gpt-6.1-sol' } })).toMatchObject({ provider: 'custom-http', source: 'config' });
    expect(resolveModel('tts', { config, overrides: { tts: 'edge' } })).toMatchObject({ provider: 'edge', source: 'override' });
  });

  it('每个功能都能解析', () => {
    for (const f of FEATURE_KEYS) expect(resolveModel(f).feature).toBe(f);
  });
});
