import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readJournal } from '@window-audit/journal';
import { createClient } from 'minecraft-protocol';
import { describe, expect, it } from 'vitest';
import { parseProxyConfig, WindowProxy } from '../../src/index.js';

const enabled = process.env.WINDOW_AUDIT_INTEGRATION === '1';

const SERVERS = [
  { version: '1.20.4', port: 25574 },
  { version: '1.21.1', port: 25575 },
  { version: '1.21.4', port: 25576 },
] as const;

function once(
  emitter: ReturnType<typeof createClient>,
  event: 'login' | 'end',
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out after ${timeoutMs}ms waiting for "${event}"`)),
      timeoutMs,
    );
    emitter.once(event, () => {
      clearTimeout(timer);
      resolve();
    });
    emitter.once('error', (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/**
 * Opt-in smoke test against the Paper stack in docker-compose.test.yml.
 * It verifies that the proxy can bridge a real 1.20+ client, that the
 * upstream accepts the handshake, and that a valid journal is written.
 */
describe.skipIf(!enabled)('Paper integration', () => {
  for (const server of SERVERS) {
    it(`records a ${server.version} session through the proxy`, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'wa-integration-'));
      const proxy = new WindowProxy({
        config: parseProxyConfig({
          version: server.version,
          listen: { host: '127.0.0.1', port: 0 },
          upstream: { host: '127.0.0.1', port: server.port },
          recording: {
            enabled: true,
            mode: 'all',
            path: dir,
            redaction: 'none',
          },
          logging: { level: 'silent' },
        }),
      });

      let client: ReturnType<typeof createClient> | null = null;
      try {
        const endpoint = await proxy.start();
        client = createClient({
          host: endpoint.host,
          port: endpoint.port,
          username: 'AuditIT',
          version: server.version,
          auth: 'offline',
          keepAlive: true,
          hideErrors: true,
        });
        await once(client, 'login', 60_000);
        client.end('integration-done');
        await once(client, 'end', 10_000).catch(() => undefined);
        client = null;
        await proxy.stop();

        // The writer opens one subdirectory per session under recording.path.
        const journalPath = proxy.historySessions().at(-1)?.journalPath;
        if (!journalPath) throw new Error('proxy did not write a journal');
        const journal = await readJournal(journalPath, { strict: false });
        expect(journal.header.minecraftVersion).toBe(server.version);
        expect(
          journal.records.some((record) => record.type === 'session' && record.action === 'open'),
        ).toBe(true);
        expect(
          journal.records.some((record) => record.type === 'session' && record.action === 'close'),
        ).toBe(true);
      } finally {
        try {
          client?.end('integration-abort');
        } catch {
          // already closed
        }
        await proxy.stop().catch(() => undefined);
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
