import assert from 'node:assert/strict';
import { test } from 'node:test';

import { patchModule } from './blood-growth.mjs';

function leb(value) {
  const out = [];
  let n = value;
  do {
    let byte = n & 127;
    n >>>= 7;
    if (n !== 0) byte |= 128;
    out.push(byte);
  } while (n !== 0);
  return out;
}

function section(id, payload) {
  return Buffer.from([id, ...leb(payload.length), ...payload]);
}

function buildSbrkBody({ localCount = 3, localType = 0x7f, includeGrow = true } = {}) {
  const grow = includeGrow
    ? [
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
      ]
    : [0x41, 0x00];
  const code = [
    0x02,
    0x40, // block $block1 (void)
    0x02,
    0x40, // block $block (void)
    0x20,
    0x00, // local.get $0
    0x42,
    0xf0,
    0xff,
    0xff,
    0xff,
    0x0f, // i64.const 4294967280
    0x56, // i64.gt_u
    0x0d,
    0x00, // br_if $block
    0x41,
    0x01, // i32.const 1
    0x21,
    0x01, // local.set $1
    0x20,
    0x00, // local.get $0
    0xa7, // i32.wrap_i64
    0x41,
    0x7f, // i32.const -1
    0x6a, // i32.add
    0x41,
    0x10, // i32.const 16
    0x76, // i32.shr_u
    0x22,
    0x02, // local.tee $2
    0x3f,
    0x00, // memory.size 0
    0x22,
    0x03, // local.tee $3
    0x49, // i32.lt_u
    0x0d,
    0x01, // br_if $block1
    0x41,
    0x01, // i32.const 1
    0x21,
    0x01, // local.set $1
    ...grow,
    0x0d,
    0x01, // br_if $block1
    0x0b, // end $block
    0x41,
    0x00, // i32.const 0
    0x21,
    0x01, // local.set $1
    0x0b, // end $block1
    0x20,
    0x01, // local.get $1
    0x0b, // end func
  ];
  return [1, localCount, localType, ...code];
}

function buildModule({ initial = 4, max = 100, bodies = [buildSbrkBody()] } = {}) {
  const header = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const types = section(1, [1, 0x60, 1, 0x7e, 1, 0x7f]);
  const funcs = section(3, [bodies.length, ...bodies.map(() => 0)]);
  const memory = section(5, [1, 0x01, ...leb(initial), ...leb(max)]);
  const fnName = Buffer.from('ensure');
  const memName = Buffer.from('mem');
  const exports = section(7, [2, fnName.length, ...fnName, 0x00, 0x00, memName.length, ...memName, 0x02, 0x00]);
  const code = section(10, [bodies.length, ...bodies.flatMap((body) => [...leb(body.length), ...body])]);
  return Buffer.concat([header, types, funcs, memory, exports, code]);
}

test('patchModule rewrites sbrk to grow geometrically and caps each step at 256 pages', async () => {
  const { instance } = await WebAssembly.instantiate(patchModule(buildModule({ initial: 4, max: 100 })));
  const pages = () => instance.exports.mem.buffer.byteLength / 65536;

  assert.equal(pages(), 4);
  assert.equal(instance.exports.ensure(5n * 65536n), 1);
  assert.equal(pages(), 8);
  assert.equal(instance.exports.ensure(9n * 65536n), 1);
  assert.equal(pages(), 16);

  const { instance: capped } = await WebAssembly.instantiate(patchModule(buildModule({ initial: 300, max: 1000 })));
  assert.equal(capped.exports.ensure(301n * 65536n), 1);
  assert.equal(capped.exports.mem.buffer.byteLength / 65536, 556);
});

test('patchModule falls back to exact page growth under constrained memory limits', async () => {
  const { instance } = await WebAssembly.instantiate(patchModule(buildModule({ initial: 4, max: 5 })));

  // Geometric +4 exceeds max=5; exact +1 must succeed.
  assert.equal(instance.exports.ensure(5n * 65536n), 1);
  assert.equal(instance.exports.mem.buffer.byteLength / 65536, 5);
  // Exceeding max=5 must return 0.
  assert.equal(instance.exports.ensure(6n * 65536n), 0);
  assert.equal(instance.exports.mem.buffer.byteLength / 65536, 5);
});

test('patchModule rejects missing, duplicate, or unexpected Blood sbrk layouts', () => {
  assert.throws(
    () => patchModule(buildModule({ bodies: [buildSbrkBody({ includeGrow: false })] })),
    /Expected exactly 1 Blood sbrk memory\.grow site, found 0/,
  );
  assert.throws(
    () => patchModule(buildModule({ bodies: [buildSbrkBody(), buildSbrkBody()] })),
    /Expected exactly 1 Blood sbrk memory\.grow site, found 2/,
  );
  assert.throws(
    () => patchModule(buildModule({ bodies: [buildSbrkBody({ localCount: 4 })] })),
    /Unexpected local layout in Blood sbrk function/,
  );
});
