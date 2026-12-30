// Group similar function bodies within the 32 KiB DEFLATE window. Give
// Binaryen temporary names so it can do all index and table relocation.
// The input is the stripped, import-free output of the first wasm-opt pass.
import { readFileSync, writeFileSync } from 'node:fs';

const [input, output] = process.argv.slice(2);
const bytes = readFileSync(input);
let offset = 8;
function readSize() {
  let value = 0;
  for (let shift = 0; shift < 35; shift += 7) {
    const byte = bytes.readUInt8(offset++);
    value += (byte & 127) * 2 ** shift;
    if (byte < 128) return value;
  }
  throw new Error('Invalid WASM section length');
}

const bodies = [];
while (offset < bytes.length) {
  const section = bytes.readUInt8(offset++);
  const length = readSize();
  const end = offset + length;
  if (section === 2 || (section === 0 && bytes.toString('ascii', offset, offset + 5) === '\x04name'))
    throw new Error('Expected an import-free WASM module without debug names');
  if (section === 10) {
    const count = readSize();
    while (bodies.length < count) {
      const size = readSize();
      bodies.push(bytes.subarray(offset, offset + size));
      offset += size;
    }
    if (offset !== end) throw new Error('Invalid WASM code section');
  }
  offset = end;
}

// Index distinct six-byte substrings, which fit exactly in a JS number.
// Favor rarer matches and discount older neighbors as their bytes recede.
const index = new Map();
const neighbors = bodies.map((body, id) => {
  const keys = new Set();
  for (let i = 0; i + 6 <= body.length; i++) keys.add(body.readUIntLE(i, 6));
  return [...keys].map((key) => {
    let matches = index.get(key);
    if (!matches) index.set(key, (matches = []));
    matches.push(id);
    return matches;
  });
});
const scores = new Float64Array(bodies.length);
const ranks = Array.from(bodies.keys());
for (let rank = 0; rank < bodies.length; rank++) {
  let best = 0;
  for (let id = 1; id < bodies.length; id++) if (scores[id] > scores[best]) best = id;
  ranks[best] = rank;
  scores[best] = -Infinity;
  const decay = Math.exp(-bodies[best].length / 9000);
  for (let id = 0; id < bodies.length; id++) scores[id] *= decay;
  for (const matches of neighbors[best]) {
    if (matches.length < 2 || matches.length > 100) continue;
    const weight = 1 / Math.sqrt(matches.length);
    for (const id of matches) scores[id] += weight / (neighbors[id].length + 10);
  }
}

function leb(n) {
  return n < 128 ? [n] : [(n & 127) | 128, ...leb(n >>> 7)];
}
function sized(data) {
  return [...leb(data.length), ...data];
}
const names = ranks.map((rank, id) => [...leb(id), ...sized(Buffer.from('f' + String(rank).padStart(8, '0')))]);
const section = [...sized(Buffer.from('name')), 1, ...sized([...leb(names.length), ...names.flat()])];
writeFileSync(output, Buffer.concat([bytes, Buffer.from([0, ...sized(section)])]));
