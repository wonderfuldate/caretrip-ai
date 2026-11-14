// Sec-MS-GEC v2 校验参数。
//
// 约 2026-10-10 起，微软 Edge 朗读服务只接受 v2 令牌（格式 "<16 位十六进制>-<64 位十六进制>"，
// 配合 Sec-MS-GEC-Version=2-{Chromium 版本}），v1 的 SHA-256(刻度 + 令牌) 一律返回 403。
//
// 本文件的算法移植自开源项目 edge-tts（https://github.com/rany2/edge-tts）的 src/edge_tts/drm.py，
// 原作者 rany 等，许可证 LGPL-3.0。本文件按同一许可证提供，独立成文件，便于替换或在协议再次变化时删除。
//
// 结构：v2 令牌 = CS64(数据, 摘要) + "-" + SHA-256(57 字节固定前缀 ‖ 数据)。
// 固定前缀不以明文出现，而是以“处理完首块前若干轮后的中间状态”和“首块消息扩展的预计算值”给出；
// 数据就是 v1 中被哈希的字符串：五分钟取整的 Windows 文件时间刻度 + TrustedClientToken。

const SHA256_INITIAL = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19] as const;

/** 首块在第 14 轮开始前的工作变量 a..h */
const SHA256_STATE = [0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a, 0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2] as const;

/** 首块消息扩展 W[16..29] 中由固定前缀决定的部分 */
const SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba, 0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6, 0xf0c31573, 0x7058ce4e,
  0x7188e606, 0x00e5ab33, 0xd258b060, 0x72766564,
] as const;

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

const SHA256_ADJUSTMENT = 0xc9dc06a7;
/** 首块第 14 轮使用调整过的轮常量 */
const BLOCK_K: readonly number[] = [...K.slice(0, 14), SHA256_ADJUSTMENT, ...K.slice(15)];
const SIGMA0_ADJUSTMENT = 0x059c0b80;
const SIGMA1_ADJUSTMENT = 0x000b92c0;

const CS64_COEFFICIENTS: readonly (readonly [number, number])[] = [
  [0xe82e91b1, 0xb32700d0],
  [0x44de24c6, 0x88dff51d],
  [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5],
  [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6],
  [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464],
  [0xbed20560, 0x3c3c74f3],
  [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1],
  [0xcb49e3c6, 0xc5626167],
];
const CS64_FACTOR = 0x82893933;
const CS64_ADJUSTMENT0 = 0xf2f90b1a;
const CS64_ADJUSTMENT1 = 0x0b1a0000;

const u32 = (x: number): number => x >>> 0;
const mul = (a: number, b: number): number => Math.imul(a, b) >>> 0;
const rotr = (x: number, n: number): number => ((x >>> n) | (x << (32 - n))) >>> 0;
const rol16 = (x: number): number => ((x << 16) | (x >>> 16)) >>> 0;
const sigma0 = (x: number): number => (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
const sigma1 = (x: number): number => (rotr(x, 17) ^ rotr(x, 19) ^ (x >>> 10)) >>> 0;

/** 从第 first 轮执行到第 63 轮，返回工作变量（未与状态相加） */
function rounds(state: readonly number[], w: readonly number[], first: number): number[] {
  const k = first === 14 ? BLOCK_K : K;
  let [a, b, c, d, e, f, g, h] = state;
  for (let i = first; i < 64; i += 1) {
    const t1 = h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + (g ^ (e & (f ^ g))) + k[i] + w[i];
    const t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) | (c & (a | b)));
    h = g;
    g = f;
    f = e;
    e = u32(d + t1);
    d = c;
    c = b;
    b = a;
    a = u32(t1 + t2);
  }
  return [a, b, c, d, e, f, g, h];
}

/** 消息扩展：补齐 w[from..63] */
function expand(w: number[], from = 16): void {
  for (let i = from; i < 64; i += 1) w.push(u32(sigma1(w[i - 2]) + w[i - 7] + sigma0(w[i - 15]) + w[i - 16]));
}

/** 用数据的前 7 字节完成首块，返回首块之后的哈希状态 */
function initState(head: Uint8Array): number[] {
  const w: number[] = new Array<number>(14).fill(0);
  w.push((head[0] << 16) | (head[1] << 8) | head[2]);
  w.push(u32((head[3] << 24) | (head[4] << 16) | (head[5] << 8) | head[6]));
  for (let i = 16; i < 30; i += 1) {
    let v = SHA256_SCHEDULE[i - 16];
    if (i - 2 >= 14) v += i === 16 ? u32(sigma1(w[i - 2]) ^ SIGMA1_ADJUSTMENT) : sigma1(w[i - 2]);
    if (i - 7 >= 14) v += w[i - 7];
    if (i - 15 >= 14) v += i === 29 ? u32(sigma0(w[i - 15]) ^ SIGMA0_ADJUSTMENT) : sigma0(w[i - 15]);
    w.push(u32(v));
  }
  w.push(u32(sigma1(w[28]) + w[23] + sigma0(w[15]) + w[14] + SHA256_ADJUSTMENT - K[14]));
  expand(w, 31);
  const working = rounds(SHA256_STATE, w, 14);
  return SHA256_INITIAL.map((x, i) => u32(x + working[i]));
}

/** SHA-256(57 字节固定前缀 ‖ data) */
export function prefixedSha256(data: Uint8Array): Uint8Array {
  if (data.length < 7) throw new Error('令牌数据至少需要 7 字节');
  const length = 57 + data.length;
  const pad = (((55 - length) % 64) + 64) % 64;
  const tail = data.length - 7;
  const padded = new Uint8Array(tail + 1 + pad + 8);
  padded.set(data.subarray(7), 0);
  padded[tail] = 0x80;
  const view = new DataView(padded.buffer);
  view.setBigUint64(padded.length - 8, BigInt(length * 8), false);
  let state = initState(data.subarray(0, 7));
  for (let offset = 0; offset < padded.length; offset += 64) {
    const w: number[] = [];
    for (let j = 0; j < 16; j += 1) w.push(view.getUint32(offset + j * 4, false));
    expand(w);
    const working = rounds(state, w, 0);
    state = state.map((x, i) => u32(x + working[i]));
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  state.forEach((x, i) => outView.setUint32(i * 4, x, false));
  return out;
}

/** 小端 32 位字，补零到 4 字节对齐，字数补到偶数 */
function wordsLe4Even(data: Uint8Array): number[] {
  const padded = new Uint8Array(Math.ceil(data.length / 4) * 4);
  padded.set(data);
  const view = new DataView(padded.buffer);
  const words: number[] = [];
  for (let i = 0; i < padded.length; i += 4) words.push(view.getUint32(i, true));
  if (words.length % 2) words.push(0);
  return words;
}

/** CS64 摘要，返回两个 32 位字 */
export function cs64Digest(data: Uint8Array, digest: Uint8Array): [number, number] {
  const dv = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const keyA = u32(dv.getUint32(0, true) | 1);
  const keyB = u32(dv.getUint32(4, true) | 1);
  const factors = [mul(keyA, CS64_FACTOR), mul(keyB, CS64_FACTOR)];
  const terms = CS64_COEFFICIENTS.map(([coefficient], i) => mul(coefficient, factors[i % 2]));
  const offsets = CS64_COEFFICIENTS.map(([, offset]) => offset);
  const prefixed = new Uint8Array(data.length + 1);
  prefixed.set(data, 1);
  wordsLe4Even(prefixed).forEach((word, i) => {
    let term = mul(word, i % 2 === 0 ? keyA : keyB);
    let offset = mul(rol16(word), i % 2 === 0 ? 0xef0569fb : 0xc31713db);
    if (i === 0) {
      term = u32(term + mul(CS64_ADJUSTMENT0, factors[0]));
      offset = u32(offset + CS64_ADJUSTMENT1);
    }
    terms.push(term);
    offsets.push(offset);
  });

  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i];
    const y = terms[i + 1];
    let t = rol16(u32(offsets[i] + x));
    let q = mul(t, 0x76f50f34);
    swapAcc = u32(swapAcc + u32(mul(rol16(q), 0xc3efea97) + q));
    t = rol16(u32(offsets[i + 1] + y));
    q = mul(t, 0x1881ce3c);
    swapLast = u32(mul(rol16(q), 0x35bd1ec9) + q);
    swapAcc = u32(swapAcc + swapLast);

    state = u32(mul(state, keyA) + x);
    state = mul(rol16(state), 0xcf98b111);
    state = mul(rol16(state), 0x87085b9f);
    state = mul(rol16(state), 0x12ceb96d);
    state = mul(rol16(state), 0x257e1d83);
    acc = u32(acc + state);
    t = u32(mul(state, keyB) + y);
    t = mul(rol16(t), 0xa27416f5);
    t = mul(rol16(t), 0xd38396ff);
    state = mul(rol16(mul(rol16(t), 0x7c932b89)), 0xbfa49f69);
    acc = u32(acc + state);
  }
  return [u32(swapLast ^ state), u32(swapAcc ^ acc)];
}

function hex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s.toUpperCase();
}

/** v2 令牌：输入与 v1 相同的字符串（刻度十进制 + TrustedClientToken） */
export function secMsGecV2FromString(input: string): string {
  const data = new TextEncoder().encode(input);
  const digest = prefixedSha256(data);
  const [lo, hi] = cs64Digest(data, digest);
  const cs = new Uint8Array(8);
  const view = new DataView(cs.buffer);
  view.setUint32(0, lo, true);
  view.setUint32(4, hi, true);
  return `${hex(cs)}-${hex(digest)}`;
}
