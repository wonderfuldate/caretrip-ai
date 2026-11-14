import { X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { certCovers, loadOrCreateTls } from './tls';

const quiet = { log: () => {}, warn: () => {} };
const dir = mkdtempSync(join(tmpdir(), 'xiaoxing-tls-'));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('loadOrCreateTls', () => {
  it('没有证书时生成自签名证书，之后复用；主机名不全时重新生成', async () => {
    const first = await loadOrCreateTls({ dataDir: dir, logger: quiet });
    expect(first.source).toBe('generated');
    const x509 = new X509Certificate(first.cert);
    expect(x509.subjectAltName).toContain('DNS:localhost');
    expect(x509.subjectAltName).toContain('IP Address:127.0.0.1');
    expect(x509.subjectAltName).toContain('IP Address:10.178.38.51');
    const days = (Date.parse(x509.validTo) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(360);
    expect(days).toBeLessThanOrEqual(366);
    expect(x509.checkPrivateKey((await import('node:crypto')).createPrivateKey(first.key))).toBe(true);

    const again = await loadOrCreateTls({ dataDir: dir, logger: quiet });
    expect(again.source).toBe('existing');
    expect(again.cert).toBe(first.cert);

    const extra = await loadOrCreateTls({ dataDir: dir, extraHosts: ['xiaoxing.lan', '192.168.1.8'], logger: quiet });
    expect(extra.source).toBe('generated');
    expect(certCovers(extra.cert, ['localhost', 'xiaoxing.lan', '192.168.1.8'])).toBe(true);
    // 快过期时视为不可用
    expect(certCovers(extra.cert, ['localhost'], Date.now() + 362 * 86_400_000)).toBe(false);
  });
});
