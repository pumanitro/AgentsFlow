// Keeps credentials out of anything written to disk or shown in a terminal.
// Two tools: `redactSecrets` for text on its way out, and `scrubFileInPlace`
// for copies that already landed in a file. No `electron` import, so plain Node
// can load this module.

import * as fs from 'fs';

export const TOKEN_PATTERN_SOURCE = 'sk-ant-[A-Za-z0-9_-]{16,}';
const TOKEN_TEXT = '<REDACTED-TOKEN>';
const VALUE_TEXT = '<redacted>';

const SECRET_KEYS = 'accessToken|refreshToken|access_token|refresh_token|id_token|client_secret|apiKey|api_key|password';
/** Cheap pre-check: nearly every log line has none of these and is returned as is. */
const TRIGGER = new RegExp(`sk-ant-|${SECRET_KEYS}`);
const TOKEN_RE = new RegExp(TOKEN_PATTERN_SOURCE, 'g');
// `"key":"value"`. Group 1 is the run of backslashes before the quotes, so the
// same pair is also found inside JSON that was itself stringified (`\"key\":`).
// A value whose closing quote was cut off is taken to the end of the text.
const PAIR_RE = new RegExp(
  `(?<!\\\\)(\\\\*)"(${SECRET_KEYS})\\1"(\\s*:\\s*)\\1"[^]*?((?<!\\\\)\\1"|$)`,
  'g',
);

/** Pure and idempotent. Text without a credential is returned untouched. */
export function redactSecrets(text: string): string {
  if (!TRIGGER.test(text)) return text;
  return text
    .replace(PAIR_RE, (_m, esc: string, key: string, colon: string, close: string) =>
      `${esc}"${key}${esc}"${colon}${esc}"${VALUE_TEXT}${close}`)
    .replace(TOKEN_RE, TOKEN_TEXT);
}

/** Overwrites every token in `buf` with a mask of the same length; returns where they were, in bytes. */
export function maskTokensInBuffer(buf: Buffer): Array<{ start: number; length: number }> {
  const found: Array<{ start: number; length: number }> = [];
  // latin1 maps one byte to one character, so match indexes are byte offsets.
  for (const m of buf.toString('latin1').matchAll(TOKEN_RE)) {
    const length = m[0].length;
    buf.write(TOKEN_TEXT.padEnd(length, '*'), m.index, length, 'latin1');
    found.push({ start: m.index, length });
  }
  return found;
}

/**
 * Masks tokens in a file another process may be appending to, and returns how
 * many. Only the matched bytes are written, at their own offsets: a truncate or
 * a rename-over would lose lines appended meanwhile. 0 for a missing file.
 */
export function scrubFileInPlace(file: string): number {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r+');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
  try {
    const buf = Buffer.alloc(fs.fstatSync(fd).size);
    let read = 0;
    while (read < buf.length) {
      const n = fs.readSync(fd, buf, read, buf.length - read, read);
      if (n === 0) break;
      read += n;
    }
    const found = maskTokensInBuffer(buf.subarray(0, read));
    for (const { start, length } of found) {
      fs.writeSync(fd, buf.subarray(start, start + length), 0, length, start);
    }
    if (found.length > 0) fs.fsyncSync(fd);
    return found.length;
  } finally {
    fs.closeSync(fd);
  }
}
