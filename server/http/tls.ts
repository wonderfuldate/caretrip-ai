// HTTPS 证书：浏览器只在 HTTPS（或 localhost）下允许页面使用麦克风（需求 25.4）。
// 优先使用 TLS_CERT_FILE、TLS_KEY_FILE；没有配置时使用 {dataDir}/certs 下的自签名证书，
// 没有、快过期或主机名不全时重新生成（有效期 1 年，SAN 包含 localhost、127.0.0.1、10.178.38.51 和 TLS_HOSTS）。
import { X509Certificate } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { generate } from 'selfsigned';

/** 默认包含的主机：本机和公司虚拟机 */
export const DEFAULT_TLS_HOSTS = ['localhost', '127.0.0.1', '10.178.38.51'] as const;
export const CERT_DIR_NAME = 'certs';
export const CERT_FILE_NAME = 'server.crt';
export const KEY_FILE_NAME = 'server.key';
/** 剩余有效期不足这么多天时重新生成 */
const RENEW_BEFORE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface TlsMaterial {
  key: string;
  cert: string;
  /** env：自备证书；existing：已有的自签名证书；generated：本次生成 */
  source: 'env' | 'existing' | 'generated';
  certFile: string;
  keyFile: string;
  hosts: string[];
  validTo?: string;
}

export interface LoadTlsOptions {
  dataDir: string;
  certFile?: string;
  keyFile?: string;
  extraHosts?: readonly string[];
  logger?: Pick<Console, 'log' | 'warn'>;
  now?: () => number;
}

export function tlsHosts(extra: readonly string[] = []): string[] {
  return [...new Set([...DEFAULT_TLS_HOSTS, ...extra.map((h) => h.trim()).filter((h) => h !== '')])];
}

/** 证书是否覆盖全部主机且没有快过期 */
export function certCovers(certPem: string, hosts: readonly string[], now = Date.now()): boolean {
  let x509: X509Certificate;
  try {
    x509 = new X509Certificate(certPem);
  } catch {
    return false;
  }
  if (Date.parse(x509.validTo) - now < RENEW_BEFORE_DAYS * DAY_MS) return false;
  const san = (x509.subjectAltName ?? '').split(',').map((s) => s.trim().toLowerCase());
  return hosts.every((h) => san.includes(isIP(h) ? `ip address:${h}` : `dns:${h.toLowerCase()}`));
}

/** 生成自签名证书（RSA 2048、SHA-256、有效期 1 年） */
export async function generateSelfSigned(hosts: readonly string[], now = Date.now()): Promise<{ key: string; cert: string }> {
  // 起始时间往前放一天，避免电脑时钟稍慢时显示“证书尚未生效”
  const notBeforeDate = new Date(now - DAY_MS);
  const notAfterDate = new Date(now + 365 * DAY_MS);
  const pems = await generate([{ name: 'commonName', value: 'xiaoxing.local' }, { name: 'organizationName', value: 'Xiaoxing Demo' }], {
    keyType: 'rsa',
    keySize: 2048,
    algorithm: 'sha256',
    notBeforeDate,
    notAfterDate,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      {
        name: 'subjectAltName',
        altNames: hosts.map((h) => (isIP(h) ? { type: 7 as const, ip: h } : { type: 2 as const, value: h })),
      },
    ],
  });
  return { key: pems.private, cert: pems.cert };
}

/** 读取或生成 HTTPS 证书；失败时抛出，由调用方写警告 */
export async function loadOrCreateTls(options: LoadTlsOptions): Promise<TlsMaterial> {
  const logger = options.logger ?? console;
  const now = options.now ?? Date.now;
  const hosts = tlsHosts(options.extraHosts);

  if (options.certFile && options.keyFile) {
    try {
      return {
        key: readFileSync(options.keyFile, 'utf8'),
        cert: readFileSync(options.certFile, 'utf8'),
        source: 'env',
        certFile: options.certFile,
        keyFile: options.keyFile,
        hosts: [],
      };
    } catch (err) {
      logger.warn(`[xiaoxing] 读取 TLS_CERT_FILE、TLS_KEY_FILE 失败（${(err as Error).message}），改用自签名证书`);
    }
  } else if (options.certFile || options.keyFile) {
    logger.warn('[xiaoxing] TLS_CERT_FILE 和 TLS_KEY_FILE 需要同时配置，改用自签名证书');
  }

  const dir = join(options.dataDir, CERT_DIR_NAME);
  const certFile = join(dir, CERT_FILE_NAME);
  const keyFile = join(dir, KEY_FILE_NAME);
  if (existsSync(certFile) && existsSync(keyFile)) {
    const cert = readFileSync(certFile, 'utf8');
    const key = readFileSync(keyFile, 'utf8');
    if (certCovers(cert, hosts, now())) {
      return { key, cert, source: 'existing', certFile, keyFile, hosts, validTo: new X509Certificate(cert).validTo };
    }
    logger.log('[xiaoxing] 自签名证书快过期或主机名不全，重新生成');
  }

  const { key, cert } = await generateSelfSigned(hosts, now());
  mkdirSync(dir, { recursive: true });
  writeFileSync(keyFile, key, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(keyFile, 0o600);
  } catch {
    // Windows 上忽略
  }
  writeFileSync(certFile, cert, 'utf8');
  logger.log(`[xiaoxing] 已生成自签名证书 ${certFile}（主机：${hosts.join('、')}）`);
  return { key, cert, source: 'generated', certFile, keyFile, hosts, validTo: new X509Certificate(cert).validTo };
}
