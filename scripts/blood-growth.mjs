// Blood's wasm32 sbrk grows linear memory to the exact page needed. During
// large compiles, imports or staged batches, dozens of tiny memory.grow calls
// force V8 to run back-to-back full Mark-Compact GCs on an idle JS heap.
// Rewrite that single grow delta to expand geometrically (up to 16 MiB per
// step), falling back to the exact delta when the larger growth is denied.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_EXTRA_PAGES = 256; // 16 MiB
const ORIGINAL_GROW = Buffer.from([
  0x20,
  0x02, // local.get $2 (target_page)
  0x20,
  0x03, // local.get $3 (current_pages)
  0x6b, // i32.sub
  0x41,
  0x01, // i32.const 1
  0x6a, // i32.add
  0x40,
  0x00, // memory.grow 0
  0x41,
  0x7f, // i32.const -1
  0x47, // i32.ne
]);

function readLeb(bytes, state) {
  let value = 0;
  for (let shift = 0; shift < 35; shift += 7) {
    const byte = bytes.readUInt8(state.offset++);
    value += (byte & 127) * 2 ** shift;
    if (byte < 128) return value;
  }
  throw new Error('Invalid LEB128 integer in WASM module');
}

function writeLeb(value) {
  const out = [];
  let n = value;
  do {
    let byte = n & 127;
    n >>>= 7;
    if (n !== 0) byte |= 128;
    out.push(byte);
  } while (n !== 0);
  return Buffer.from(out);
}

function withSize(payload) {
  return Buffer.concat([writeLeb(payload.length), payload]);
}

function rewriteBody(body) {
  const state = { offset: 0 };
  const declCount = readLeb(body, state);
  const localsStart = state.offset;
  let totalLocals = 0;
  const groups = [];
  for (let i = 0; i < declCount; i += 1) {
    const count = readLeb(body, state);
    const type = body.readUInt8(state.offset++);
    groups.push([count, type]);
    totalLocals += count;
  }
  const code = body.subarray(state.offset);
  if (totalLocals !== 3 || !groups.every(([, type]) => type === 0x7f)) {
    throw new Error('Unexpected local layout in Blood sbrk function');
  }
  const match = code.indexOf(ORIGINAL_GROW);
  if (match < 0 || code.indexOf(ORIGINAL_GROW, match + 1) >= 0) {
    throw new Error('Expected exact sbrk memory.grow sequence');
  }
  // Keep locals $0..$3 untouched; append one i32 local $4 for needed pages.
  groups.push([1, 0x7f]);
  const newLocals = Buffer.concat([
    writeLeb(groups.length),
    ...groups.map(([count, type]) => Buffer.concat([writeLeb(count), Buffer.from([type])])),
  ]);
  const maxExtraLeb = writeLeb(MAX_EXTRA_PAGES);
  const replacement = Buffer.concat([
    // $4 = ($2 - $3) + 1 (exact needed pages)
    Buffer.from([0x20, 0x02, 0x20, 0x03, 0x6b, 0x41, 0x01, 0x6a, 0x21, 0x04]),
    // $3 = min($3, MAX_EXTRA_PAGES) (double current pages, capped at 16 MiB)
    Buffer.from([0x20, 0x03, 0x41, ...maxExtraLeb, 0x4b]),
    Buffer.from([0x04, 0x40, 0x41, ...maxExtraLeb, 0x21, 0x03, 0x0b]),
    // $2 = max($4, $3)
    Buffer.from([0x20, 0x04, 0x20, 0x03, 0x20, 0x04, 0x20, 0x03, 0x4b, 0x1b, 0x21, 0x02]),
    // Try geometric growth first; fall back to exact delta if denied.
    Buffer.from([0x20, 0x02, 0x40, 0x00, 0x41, 0x7f, 0x47]),
    Buffer.from([0x04, 0x7f, 0x41, 0x01, 0x05]),
    Buffer.from([0x20, 0x02, 0x20, 0x04, 0x47]),
    Buffer.from([0x04, 0x7f, 0x20, 0x04, 0x40, 0x00, 0x41, 0x7f, 0x47, 0x05, 0x41, 0x00, 0x0b]),
    Buffer.from([0x0b]),
  ]);
  // Verify we kept the original prefix bytes intact (up to localsStart === 1).
  if (localsStart !== 1) {
    throw new Error('Unexpected local declaration encoding in Blood sbrk function');
  }
  const newCode = Buffer.concat([code.subarray(0, match), replacement, code.subarray(match + ORIGINAL_GROW.length)]);
  return Buffer.concat([newLocals, newCode]);
}

export function patchModule(bytes) {
  const sections = [bytes.subarray(0, 8)];
  const state = { offset: 8 };
  let patched = 0;
  while (state.offset < bytes.length) {
    const id = bytes.readUInt8(state.offset++);
    const size = readLeb(bytes, state);
    const payload = bytes.subarray(state.offset, state.offset + size);
    state.offset += size;
    if (id !== 10) {
      sections.push(Buffer.concat([Buffer.from([id]), withSize(payload)]));
      continue;
    }
    const inner = { offset: 0 };
    const count = readLeb(payload, inner);
    const bodies = [];
    for (let i = 0; i < count; i += 1) {
      const bodySize = readLeb(payload, inner);
      const body = payload.subarray(inner.offset, inner.offset + bodySize);
      inner.offset += bodySize;
      if (body.includes(ORIGINAL_GROW)) {
        bodies.push(withSize(rewriteBody(body)));
        patched += 1;
      } else {
        bodies.push(withSize(body));
      }
    }
    if (inner.offset !== payload.length) {
      throw new Error('Invalid code section in WASM module');
    }
    const newPayload = Buffer.concat([writeLeb(count), ...bodies]);
    sections.push(Buffer.concat([Buffer.from([id]), withSize(newPayload)]));
  }
  if (patched !== 1) {
    throw new Error(`Expected exactly 1 Blood sbrk memory.grow site, found ${patched}`);
  }
  return Buffer.concat(sections);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) {
    throw new Error('Usage: node scripts/blood-growth.mjs <input.wasm> <output.wasm>');
  }
  writeFileSync(output, patchModule(readFileSync(input)));
}
