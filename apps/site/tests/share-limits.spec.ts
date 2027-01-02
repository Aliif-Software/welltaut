import type { EngineValue } from '@welltaut/core';
import { expect, it } from 'vitest';

import { serializeDownload } from '../../shared/playground/compile';
import { JSON_FILE_MAX_BYTES, PresetId, SHARE_PAYLOAD_VERSION, ShareMode } from '../../shared/playground/constants';
import {
  collectSchemaFieldPaths,
  MAX_VIEW_MODEL_NODES,
  type JsonObjectSchema,
} from '../../shared/playground/schema-utils';
import {
  decodeShareHash,
  encodeSharePayload,
  parseUploadedPayload,
  readUploadedPayload,
  type StateSharePayload,
} from '../../shared/playground/share';
import { assertBoundedTree, compactTables, expandTables } from '../../shared/playground/share-tables';

it('preserves JSON omission of undefined cells in otherwise uniform records', () => {
  const missing = { name: 'one', value: undefined };
  const present = { name: 'two', value: null };
  for (const rows of [
    [missing, present],
    [present, missing],
    [missing, missing],
  ]) {
    expect(expandTables(JSON.parse(JSON.stringify(compactTables(rows))))).toStrictEqual(
      JSON.parse(JSON.stringify(rows)),
    );
  }
});

function sharedState(depth: number): StateSharePayload {
  let reads = 0;
  let value: EngineValue[] = new Proxy([1], {
    get(target, key, receiver) {
      if (key === '0' && ++reads > 8) throw new Error('Repeated leaf traversal');
      return Reflect.get(target, key, receiver);
    },
  });
  for (let i = 0; i < depth; i++) value = [value, value];
  return {
    v: SHARE_PAYLOAD_VERSION,
    mode: ShareMode.State,
    preset: PresetId.BlankStarter,
    state: { version: 2, values: { x: value }, errors: {}, rowKeys: {}, order: {}, presentContainers: [] },
  };
}

it('checks expanded node limits before creating a link or comparing a preset schema', async () => {
  for (const depth of [14, 60]) {
    await expect(encodeSharePayload(sharedState(depth))).resolves.toMatchObject({ ok: false, reason: 'oversized' });
  }
  const schema = sharedState(60).state.values;
  await expect(encodeSharePayload({ ...sharedState(0), schema })).resolves.toMatchObject({
    ok: false,
    reason: 'oversized',
  });
  expect(() => serializeDownload(sharedState(60))).toThrow(/node limit/);
  const large = Array.from({ length: 32768 }, () => 'x');
  await expect(
    encodeSharePayload({
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.Inputs,
      preset: PresetId.BlankStarter,
      data: { large },
    }),
  ).resolves.toMatchObject({ ok: false, reason: 'oversized' });
});

it('preserves literal table and escape markers in downloaded JSON as well as links', async () => {
  const payload = {
    v: SHARE_PAYLOAD_VERSION,
    mode: ShareMode.Inputs,
    preset: PresetId.BlankStarter,
    data: { escaped: ['$e', [1, 2]], table: ['$t', ['a'], [[1]]], rows: [{ x: ['$e', []] }, { x: ['$t', [], []] }] },
  } as const;
  const expected = { ok: true, payload: { data: payload.data } };
  expect(parseUploadedPayload(serializeDownload(payload))).toMatchObject(expected);
  const link = await encodeSharePayload(payload);
  expect(link.ok).toBe(true);
  if (link.ok) expect(await decodeShareHash(link.hash)).toMatchObject(expected);
});

it('applies text and node budgets to the root itself', () => {
  expect(() => assertBoundedTree('abc', 3, 1)).not.toThrow();
  expect(() => assertBoundedTree('abc', 2, 1)).toThrow(/size limit/);
  for (const root of [null, '', {}, []]) {
    expect(() => assertBoundedTree(root, 3, 0)).toThrow(/node limit/);
  }
});

it('round-trips files above the link limit, counting UTF-8 bytes in both directions', async () => {
  const payload = {
    v: SHARE_PAYLOAD_VERSION,
    mode: ShareMode.Inputs,
    preset: PresetId.BlankStarter,
    data: { note: 'é'.repeat(66_000) },
  } as const;
  await expect(encodeSharePayload(payload)).resolves.toMatchObject({ ok: false, reason: 'oversized' });
  const json = serializeDownload(payload);
  expect(parseUploadedPayload(json)).toMatchObject({ ok: true, payload: { data: payload.data } });
  const rows = Array.from({ length: 33_000 }, () => 1);
  expect(parseUploadedPayload(serializeDownload({ ...payload, data: { rows } })).ok).toBe(true);
  const tooLarge = { ...payload, data: { note: 'é'.repeat(JSON_FILE_MAX_BYTES / 2) } };
  expect(() => serializeDownload(tooLarge)).toThrow(/byte limit/);
  expect(parseUploadedPayload(JSON.stringify(tooLarge))).toMatchObject({ ok: false, reason: 'oversized' });
  const file = new File([json], 'payload.json');
  Object.defineProperty(file, 'size', { value: JSON_FILE_MAX_BYTES + 1 });
  await expect(readUploadedPayload(file)).resolves.toMatchObject({ ok: false, reason: 'oversized' });
});

it.each(['v', 'schemaFormat', 'mode'])('reports malformed %s without coercing JSON objects', async (key) => {
  const bad: Record<string, unknown> = {
    v: SHARE_PAYLOAD_VERSION,
    mode: ShareMode.Inputs,
    schema: {},
    data: {},
    [key]: { toString: null },
  };
  const text = JSON.stringify(bad);
  const expected = { ok: false, reason: key === 'v' ? 'unsupported_version' : 'invalid' };
  expect(parseUploadedPayload(text)).toMatchObject(expected);
  const hash = '#pg=u.' + btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  await expect(decodeShareHash(hash)).resolves.toMatchObject(expected);
});

it('charges a row and its cell separately when expanding compact tables', () => {
  let value: unknown = 1;
  for (let i = 0; i < 32; i++) value = ['$t', ['p'], [[value]]];
  expect(() => assertBoundedTree(expandTables(value))).not.toThrow();
  expect(() => expandTables({ tooDeep: value })).toThrow(/nesting/);
});

it('bounds shared object path expansion while retaining legitimate sibling paths', () => {
  let node: JsonObjectSchema = { type: 'object', properties: { x: { type: 'number' } } };
  const pair = () => ({ type: 'object', properties: { a: node, b: node } });
  expect(collectSchemaFieldPaths(pair())).toEqual(['a.x', 'b.x']);
  for (let i = 0; i < 60; i++) node = pair();
  const paths = collectSchemaFieldPaths(node);
  expect(paths.length).toBeGreaterThan(0);
  expect(paths.length).toBeLessThanOrEqual(MAX_VIEW_MODEL_NODES);
});

it('bounds repeated table keys before expansion and before sharing', async () => {
  const key = 'x'.repeat(600);
  const rows = Array.from({ length: 256 }, () => [1]);
  expect(() => expandTables(['$t', [key], rows])).toThrow(/size limit/);
  await expect(
    encodeSharePayload({
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.Inputs,
      preset: PresetId.BlankStarter,
      data: { rows: rows.map(() => ({ [key]: 1 })) },
    }),
  ).resolves.toMatchObject({ ok: false, reason: 'oversized' });
});
