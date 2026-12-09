import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Logging, PlatformConfig } from 'homebridge';

import { LocalBackend } from '../../src/backend.js';
import { parseConfig } from '../../src/config.js';
import { resetReconnectHistory } from '../../src/lib/local/socket.js';
import type { Partition } from '../../src/lib/common.js';
import { FakePanel, HAVE_PYRISCO, waitFor } from './helpers.js';

function fakeLog() {
  const lines: { level: string; text: string }[] = [];
  const record = (level: string) => (...args: unknown[]) => {
    lines.push({ level, text: args.map(String).join(' ') });
  };
  const log = Object.assign(record('info'), {
    info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug'),
    success: record('info'), log: record('info'), prefix: 'Risco',
  }) as unknown as Logging;
  return { log, lines };
}

describe('LocalBackend error handling', { skip: !HAVE_PYRISCO && 'set PYRISCO_PATH to a pyrisco checkout' }, () => {
  let panel: FakePanel;
  let backend: LocalBackend | null;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };

  beforeEach(async () => {
    resetReconnectHistory();
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
    panel = await FakePanel.start({ zones: [1, 2], partitions: [1] });
    backend = null;
  });

  afterEach(async () => {
    process.off('unhandledRejection', onUnhandled);
    await backend?.stop();
    await panel.stop();
  });

  test('an error while updating HomeKit is logged, not thrown, and the connection carries on', async () => {
    const { log, lines } = fakeLog();
    const config = parseConfig({ platform: 'RiscoPanel', host: '127.0.0.1', port: panel.port, code: '1234' } as PlatformConfig);
    backend = new LocalBackend(log, config);
    backend.on('synced', () => {
      throw new Error('accessory setup failed');
    });
    const seen: Partition[] = [];
    backend.on('partition', (p: Partition) => {
      seen.push(p);
      throw new Error('accessory update failed');
    });
    backend.start();
    await waitFor(() => lines.some((l) => l.text.includes('accessory setup failed')));
    assert.ok(lines.some((l) => l.level === 'error' && l.text.includes('Error updating HomeKit (synced)')));
    assert.equal(backend.available, true);
    // Status updates keep flowing after a listener fails.
    await panel.push('PSTT1=EA----');
    await waitFor(() => seen.length === 1);
    await waitFor(() => lines.some((l) => l.text.includes('accessory update failed')));
    await panel.push('PSTT1=E-----');
    await waitFor(() => seen.length === 2);
    assert.equal(seen[1].disarmed, true);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(unhandled, []);
  });
});
