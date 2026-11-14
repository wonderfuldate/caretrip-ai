import { describe, expect, it } from 'vitest';
import { iterateSse, SseParser, type SseEvent } from './sse';

function parseAll(chunks: string[]): SseEvent[] {
  const events: SseEvent[] = [];
  const parser = new SseParser((e) => events.push(e));
  for (const c of chunks) parser.push(c);
  parser.end();
  return events;
}

function byteStream(bytes: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.slice(i, i + chunkSize));
      controller.close();
    },
  });
}

const SAMPLE =
  ': 心跳\r\n' +
  'event: response.created\r\n' +
  'data: {"type":"response.created"}\r\n' +
  '\r\n' +
  'event: response.output_text.delta\n' +
  'data: {"delta":"正在查高铁"}\n' +
  '\n' +
  'data: 第一行\n' +
  'data:第二行\n' +
  'id: 7\n' +
  '\n' +
  'data: [DONE]\n\n';

const EXPECTED: SseEvent[] = [
  { event: 'response.created', data: '{"type":"response.created"}' },
  { event: 'response.output_text.delta', data: '{"delta":"正在查高铁"}' },
  { data: '第一行\n第二行', id: '7' },
  { data: '[DONE]', id: '7' },
];

describe('SseParser', () => {
  it('解析 event 和 data，忽略注释，多行 data 用换行连接', () => {
    expect(parseAll([SAMPLE])).toEqual(EXPECTED);
  });

  it('在任意位置拆成两块（包括 \\r 和 \\n 之间）结果都相同', () => {
    for (let i = 1; i < SAMPLE.length; i += 1) {
      expect(parseAll([SAMPLE.slice(0, i), SAMPLE.slice(i)])).toEqual(EXPECTED);
    }
  });

  it('流结束时没有空行也会发出最后一条事件', () => {
    expect(parseAll(['data: a\n\ndata: b'])).toEqual([{ data: 'a' }, { data: 'b' }]);
    expect(parseAll(['event: x\n\n'])).toEqual([]);
  });
});

describe('iterateSse', () => {
  it('汉字的 UTF-8 字节被拆到不同块时也能正确解码', async () => {
    const bytes = new TextEncoder().encode(SAMPLE);
    for (const size of [1, 2, 3, 5, 7]) {
      const events: SseEvent[] = [];
      for await (const e of iterateSse(byteStream(bytes, size))) events.push(e);
      expect(events).toEqual(EXPECTED);
    }
  });

  it('提前退出时取消读取', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: 1\n\ndata: 2\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    for await (const e of iterateSse(stream)) {
      expect(e.data).toBe('1');
      break;
    }
    expect(cancelled).toBe(true);
  });
});
