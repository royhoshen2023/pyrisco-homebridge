import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FIXTURES } from './helpers.js';
import { RiscoCrypt, createPseudoBuffer, crcOf, crcTable } from '../../src/lib/local/crypt.js';

// Generated with pyrisco's own RiscoCrypt; see the README's "Testing" section.
const vectors = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'pyrisco_vectors.json'), 'utf8'));

test('CRC table matches the one pyrisco ships', () => {
  assert.deepEqual([...crcTable()], vectors.crc_table);
});

test('keystream matches pyrisco', () => {
  assert.deepEqual([...createPseudoBuffer(0x15)], vectors.pseudo_15);
  assert.deepEqual([...createPseudoBuffer(0xABCD1234)], vectors.pseudo_big);
  assert.deepEqual([...createPseudoBuffer(0)], new Array(255).fill(0));
});

test('frames are byte-identical to pyrisco, plain and encrypted', () => {
  const crypt = new RiscoCrypt();
  crypt.setPanelId(0x15);
  for (const v of vectors.vectors) {
    assert.equal(crypt.encode(v.id, v.cmd).toString('hex'), v.plain, `plain ${JSON.stringify(v.cmd)}`);
    assert.equal(crypt.encode(v.id, v.cmd, true).toString('hex'), v.enc, `encrypted ${JSON.stringify(v.cmd)}`);
  }
});

test('decode round-trips and turns on encryption only for readable encrypted frames', () => {
  const crypt = new RiscoCrypt();
  crypt.setPanelId(0x15);
  for (const v of vectors.vectors) {
    assert.deepEqual(crypt.decode(Buffer.from(v.plain, 'hex')), [v.id, v.cmd, true]);
  }
  assert.equal(crypt.encryptedPanel, false);
  const enc = Buffer.from(vectors.vectors[0].enc, 'hex');
  const corrupt = Buffer.from(enc);
  corrupt[4] ^= 0x01;
  assert.equal(crypt.decode(corrupt)[2], false);
  assert.equal(crypt.encryptedPanel, false);
  assert.deepEqual(crypt.decode(enc), [1, 'RID', true]);
  assert.equal(crypt.encryptedPanel, true);
});

test('an encrypted frame before the panel id is unreadable and flagged', () => {
  const crypt = new RiscoCrypt();
  assert.deepEqual(crypt.decode(Buffer.from(vectors.vectors[0].enc, 'hex')), [null, '', false]);
  assert.equal(crypt.encryptedBeforeId, true);
});

test('error replies have no id', () => {
  const crypt = new RiscoCrypt();
  crypt.setPanelId(0x15);
  const body = Buffer.from('N05\x17', 'latin1');
  const frame = Buffer.concat([Buffer.from([2]), body, Buffer.from(crcOf(body)), Buffer.from([3])]);
  assert.deepEqual(crypt.decode(frame), [null, 'N05', true]);
});
