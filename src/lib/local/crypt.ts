/**
 * Framing, CRC and panel-id encryption of the Risco local protocol,
 * ported from pyrisco/local/risco_crypt.py.
 *
 * A frame is STX [0x11 if encrypted] payload ETX, where the payload is
 * `<2-digit id><command>\x17<CRC as 4 hex digits>`, optionally XORed with a
 * keystream derived from the panel id, and with DLE, STX and ETX escaped.
 */

import { TextDecoder } from 'util';

const ENCRYPTION_FLAG_INDEX = 1;
const ENCRYPTION_FLAG_VALUE = 17;

export const START = 0x02;
export const END = 0x03;
export const DLE = 0x10;
const SEPARATOR = 0x17;

const ESCAPED_START = Buffer.from([DLE, START]);
const ESCAPED_END = Buffer.from([DLE, END]);
const ESCAPED_DLE = Buffer.from([DLE, DLE]);

/** The CRC-16/MODBUS table pyrisco ships base64-encoded. */
const CRC_TABLE: number[] = (() => {
  const table: number[] = [];
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    }
    table.push(crc);
  }
  return table;
})();

export function crcTable(): readonly number[] {
  return CRC_TABLE;
}

function isEncrypted(frame: Buffer): boolean {
  return frame[ENCRYPTION_FLAG_INDEX] === ENCRYPTION_FLAG_VALUE;
}

/** Replace every non-overlapping occurrence, left to right, like bytes.replace. */
function replaceAll(buffer: Buffer, search: Buffer, replacement: Buffer): Buffer {
  const parts: Buffer[] = [];
  let from = 0;
  for (;;) {
    const at = buffer.indexOf(search, from);
    if (at < 0) {
      break;
    }
    parts.push(buffer.subarray(from, at), replacement);
    from = at + search.length;
  }
  if (parts.length === 0) {
    return buffer;
  }
  parts.push(buffer.subarray(from));
  return Buffer.concat(parts);
}

export function crcOf(data: Uint8Array): string {
  let crc = 0xffff;
  for (const b of data) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc & 0xff) ^ b];
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function createPseudoBuffer(panelId: number): Buffer {
  const length = 255;
  const buffer = Buffer.alloc(length);
  if (panelId === 0) {
    return buffer;
  }
  const taps = [2, 4, 16, 32768];
  // Only the low 16 bits are ever read, so keep pid small.
  let pid = panelId & 0xffff;
  for (let i = 0; i < length; i++) {
    let n2 = 0;
    for (const tap of taps) {
      if ((pid & tap) > 0) {
        n2 ^= 1;
      }
    }
    pid = ((pid << 1) | n2) & 0xffff;
    buffer[i] = pid & 255;
  }
  return buffer;
}

export type Decoded = [cmdId: number | null, command: string, valid: boolean];

export class RiscoCrypt {
  private pseudoBuffer: Buffer | null = null;
  private readonly decoder: TextDecoder;
  /** Outgoing mode: on once a readable encrypted frame arrives. */
  encryptedPanel = false;
  /** An encrypted frame arrived before the panel id was known. */
  encryptedBeforeId = false;

  constructor(private readonly encoding = 'utf-8') {
    // Labels can be in any encoding the panel is set to; commands are ASCII.
    this.decoder = new TextDecoder(encoding, { fatal: false });
  }

  setPanelId(panelId: number): void {
    this.pseudoBuffer = createPseudoBuffer(panelId);
  }

  get hasPanelId(): boolean {
    return this.pseudoBuffer !== null;
  }

  encode(cmdId: number, command: string, forceCrypt = false): Buffer {
    const encrypt = forceCrypt || this.encryptedPanel;
    const body = Buffer.concat([
      this.encodeText(`${String(cmdId).padStart(2, '0')}${command}`),
      Buffer.from([SEPARATOR]),
    ]);
    const full = Buffer.concat([body, Buffer.from(crcOf(body), 'ascii')]);
    const chars = this.encryptChars(full, encrypt);
    return Buffer.concat([
      Buffer.from(encrypt ? [START, ENCRYPTION_FLAG_VALUE] : [START]),
      chars,
      Buffer.from([END]),
    ]);
  }

  /** Decode a whole frame; throws on a frame with no separator or id. */
  decode(frame: Buffer): Decoded {
    const flagged = isEncrypted(frame);
    if (flagged && !this.hasPanelId) {
      // Encrypted before the panel id is known: this frame cannot be read.
      this.encryptedBeforeId = true;
      return [null, '', false];
    }
    const decrypted = this.decryptChars(frame);
    const sep = decrypted.indexOf(SEPARATOR);
    if (sep < 0 || decrypted.indexOf(SEPARATOR, sep + 1) >= 0) {
      throw new RangeError('Frame has no single separator');
    }
    const body = decrypted.subarray(0, sep);
    const crc = decrypted.subarray(sep + 1);
    // Validate received bytes before decoding labels with replacement characters.
    const valid = crc.length === 4 && crcOf(decrypted.subarray(0, sep + 1)) === crc.toString('latin1');
    const command = this.decoder.decode(body);
    if (command.length === 0) {
      throw new RangeError('Empty frame');
    }

    let cmdId: number | null;
    let commandString: string;
    if (command[0] === 'N' || command[0] === 'B') {
      cmdId = null;
      commandString = command;
    } else {
      cmdId = parseInt(command.slice(0, 2), 10);
      if (!/^\s*[+-]?\d+\s*$/.test(command.slice(0, 2))) {
        throw new RangeError(`Bad command id in frame: ${command.slice(0, 2)}`);
      }
      commandString = command.slice(2);
    }

    // Encryption is sticky for the session, even after a stray plaintext frame,
    // but only a readable encrypted frame turns it on: noise must not.
    if (flagged && valid) {
      this.encryptedPanel = true;
    }
    return [cmdId, commandString, valid];
  }

  private encodeText(text: string): Buffer {
    const enc = this.encoding.toLowerCase().replace(/[-_]/g, '');
    if (enc === 'utf8') {
      return Buffer.from(text, 'utf8');
    }
    // Commands and access codes are ASCII; latin1 maps them byte for byte.
    return Buffer.from(text, 'latin1');
  }

  private encryptChars(chars: Buffer, encrypt: boolean): Buffer {
    let out = encrypt ? this.xor(chars) : Buffer.from(chars);
    out = replaceAll(out, Buffer.from([DLE]), ESCAPED_DLE);
    out = replaceAll(out, Buffer.from([START]), ESCAPED_START);
    out = replaceAll(out, Buffer.from([END]), ESCAPED_END);
    return out;
  }

  /** Strip framing, unescape, and decrypt if flagged. */
  decryptChars(frame: Buffer): Buffer {
    const decrypt = isEncrypted(frame);
    let escaped = frame.subarray(decrypt ? 2 : 1, frame.length - 1);
    escaped = replaceAll(escaped, ESCAPED_DLE, Buffer.from([DLE]));
    escaped = replaceAll(escaped, ESCAPED_START, Buffer.from([START]));
    escaped = replaceAll(escaped, ESCAPED_END, Buffer.from([END]));
    return decrypt ? this.xor(escaped) : Buffer.from(escaped);
  }

  private xor(chars: Uint8Array): Buffer {
    const pseudo = this.pseudoBuffer;
    if (!pseudo) {
      throw new RangeError('No panel id to encrypt with');
    }
    const out = Buffer.alloc(chars.length);
    for (let i = 0; i < chars.length; i++) {
      if (i >= pseudo.length) {
        // Python's bytes(map(...)) raises IndexError past the keystream.
        throw new RangeError('Frame longer than the keystream');
      }
      out[i] = chars[i] ^ pseudo[i];
    }
    return out;
  }
}

/** An END is data only after an odd DLE count; DLE DLE END ends a frame. */
export function endIsEscaped(buffer: Buffer, endIndex: number): boolean {
  let dles = 0;
  for (let i = endIndex - 1; i >= 0 && buffer[i] === DLE; i--) {
    dles++;
  }
  return dles % 2 === 1;
}
