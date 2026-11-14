// Server-Sent Events 解析：按行读取 event、data 字段，空行结束一条事件。
// 网络分块可能把一行、一个 \r\n 甚至一个汉字的 UTF-8 字节拆到两块里，这里都能正确拼接。

export interface SseEvent {
  /** event 字段；没有时为 undefined */
  event?: string;
  /** 多行 data 用 \n 连接 */
  data: string;
  id?: string;
}

/** 增量解析器：push 文本块，遇到完整事件时回调；流结束时调用 end 冲掉最后一条 */
export class SseParser {
  private buffer = '';
  private dataLines: string[] = [];
  private eventName: string | undefined;
  private lastId: string | undefined;

  constructor(private readonly onEvent: (event: SseEvent) => void) {}

  push(text: string): void {
    if (!text) return;
    const buf = this.buffer + text;
    let start = 0;
    for (let i = 0; i < buf.length; i += 1) {
      const ch = buf[i];
      if (ch !== '\n' && ch !== '\r') continue;
      // 块末尾的 \r 可能和下一块开头的 \n 组成一个换行，先留着
      if (ch === '\r' && i === buf.length - 1) break;
      const line = buf.slice(start, i);
      if (ch === '\r' && buf[i + 1] === '\n') i += 1;
      start = i + 1;
      this.processLine(line);
    }
    this.buffer = buf.slice(start);
  }

  end(): void {
    let rest = this.buffer;
    this.buffer = '';
    if (rest.endsWith('\r')) rest = rest.slice(0, -1);
    if (rest !== '') this.processLine(rest);
    this.dispatch();
  }

  private processLine(line: string): void {
    if (line === '') {
      this.dispatch();
      return;
    }
    if (line.startsWith(':')) return; // 注释，常用作心跳
    const colon = line.indexOf(':');
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : '';
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.dataLines.push(value);
    else if (field === 'event') this.eventName = value;
    else if (field === 'id') this.lastId = value;
    // retry 和其他字段忽略
  }

  private dispatch(): void {
    if (this.dataLines.length > 0) {
      const event: SseEvent = { data: this.dataLines.join('\n') };
      if (this.eventName !== undefined) event.event = this.eventName;
      if (this.lastId !== undefined) event.id = this.lastId;
      this.onEvent(event);
    }
    this.dataLines = [];
    this.eventName = undefined;
  }
}

/** 逐条读取响应体中的 SSE 事件。调用方提前退出时取消读取，释放连接。 */
export async function* iterateSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  const queue: SseEvent[] = [];
  const parser = new SseParser((e) => queue.push(e));
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.push(decoder.decode(value, { stream: true }));
      while (queue.length > 0) yield queue.shift() as SseEvent;
    }
    finished = true;
    parser.push(decoder.decode());
    parser.end();
    while (queue.length > 0) yield queue.shift() as SseEvent;
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
