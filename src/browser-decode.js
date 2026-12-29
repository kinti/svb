// Browser-friendly async decode: uses DecompressionStream for COMPRESSED files.
// Works in any modern browser and Node ≥ 18 (both expose DecompressionStream).

import { decode } from './decoder.js?v=5';
import { ByteReader, MAX_DECOMPRESSED } from './svb.js';

const FLAG_COMPRESSED = 1;

// Read a ReadableStream into a single Uint8Array, aborting if it grows past cap
// (SPEC §12: decompression bombs must fail fast instead of being allocated).

async function readCapped(stream, cap) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) {
      await reader.cancel();
      throw new Error(`decompressed payload exceeds ${cap} bytes — rejecting possible decompression bomb`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.length; }
  return out;
}

export async function decodeAsync(buffer, opts = {}) {
  const cap = opts.maxOutputBytes ?? MAX_DECOMPRESSED;
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if ((bytes[4] & FLAG_COMPRESSED) === 0) return decode(bytes);

  // Rebuild an uncompressed copy: fixed header prefix (3 magic + version + flags)
  // followed by three varuints, then the DEFLATE-raw payload.
  const reader = new ByteReader(bytes);
  reader.pos = 5;
  reader.varuint(); reader.varuint(); reader.varuint();
  const pos = reader.pos;
  // Buffer.slice() aliases the caller's memory in Node.
  const head = Uint8Array.from(bytes.subarray(0, pos));
  head[4] &= ~FLAG_COMPRESSED;
  const body = bytes.subarray(pos);

  const stream = new Blob([body]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const payload = await readCapped(stream, cap);

  const full = new Uint8Array(head.length + payload.length);
  full.set(head, 0);
  full.set(payload, head.length);
  return decode(full);
}
