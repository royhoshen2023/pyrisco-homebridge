import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PlatformConfig } from 'homebridge';

import { ConfigError, parseConfig } from '../../src/config.js';

const base = { platform: 'RiscoPanel', name: 'Risco' } as PlatformConfig;

test('local defaults', () => {
  const c = parseConfig({ ...base, host: '10.0.0.5', code: '1234' });
  assert.equal(c.connection, 'local');
  assert.equal(c.port, 1000);
  assert.deepEqual(c.armModes, { away: 'arm', stay: 'partial', night: 'none' });
  assert.equal(c.defaultSensor, 'motion');
  assert.equal(c.bypassSwitches, false);
});

test('required fields', () => {
  assert.throws(() => parseConfig({ ...base, code: '1234' }), ConfigError);
  assert.throws(() => parseConfig({ ...base, host: '10.0.0.5' }), ConfigError);
  assert.throws(() => parseConfig({ ...base, connection: 'cloud', username: 'u', password: 'p' }), ConfigError);
  assert.equal(parseConfig({ ...base, connection: 'cloud', username: 'u', password: 'p', pin: '1' }).connection, 'cloud');
});

test('arm modes and zones are validated', () => {
  const ok = { ...base, host: 'h', code: '1' };
  assert.equal(parseConfig({ ...ok, armModes: { night: 'group-C' } }).armModes.night, 'group-C');
  assert.throws(() => parseConfig({ ...ok, armModes: { night: 'group-E' } }), ConfigError);
  assert.throws(() => parseConfig({ ...ok, armModes: { away: 'none', stay: 'none', night: 'none' } }), ConfigError);
  assert.deepEqual(parseConfig({ ...ok, zones: [{ id: '3', sensor: 'contact', name: 'Door' }] }).zones,
    [{ id: 3, sensor: 'contact', name: 'Door' }]);
  assert.throws(() => parseConfig({ ...ok, zones: [{ id: 'x' }] }), ConfigError);
  assert.throws(() => parseConfig({ ...ok, zones: [{ id: 1, sensor: 'smoke' }] }), ConfigError);
});

test('an unknown encoding is a config error, not a connection error', () => {
  const ok = { ...base, host: 'h', code: '1' };
  assert.equal(parseConfig({ ...ok, encoding: 'windows-1255' }).encoding, 'windows-1255');
  assert.throws(() => parseConfig({ ...ok, encoding: 'klingon' }), ConfigError);
});
