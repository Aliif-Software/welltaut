import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import {
  SCHEMA_COMPILE_DEBOUNCE_MS,
  SHARE_PAYLOAD_VERSION,
  SchemaFormat,
  ShareMode,
} from '../../shared/playground/constants';
import { encodeSharePayload, type InputsSharePayload } from '../../shared/playground/share';
import { usePlaygroundWorkspace } from '../src/playground/usePlaygroundWorkspace';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const inputs = {
  v: SHARE_PAYLOAD_VERSION,
  mode: ShareMode.Inputs,
  schemaFormat: SchemaFormat.WellTaut,
  schema: { note: { value: 'fresh' } },
  data: { note: 'from file' },
} satisfies InputsSharePayload;

it('loads the initial URL share under StrictMode', async () => {
  const encoded = await encodeSharePayload(inputs);
  if (!encoded.ok) throw new Error(encoded.message);
  const { result } = renderHook(() => usePlaygroundWorkspace({ initialHash: encoded.hash }), {
    wrapper: StrictMode,
  });
  await waitFor(() => expect(result.current.wt.getValue('note')).toBe(inputs.data.note));
  expect(result.current.presetId).toBe('');
  expect(result.current.activePreset).toBeUndefined();
  expect(result.current.shareStatus?.kind).toBe('ok');
});

function delayedRead() {
  let resolve: (text: string) => void;
  const promise = new Promise<string>((finish) => {
    resolve = finish;
  });
  return { read: () => promise, finish: (text: string) => resolve(text) };
}

function workspace() {
  const { result, unmount } = renderHook(() => usePlaygroundWorkspace({ initialHash: '' }));
  async function upload(payload: unknown, read = async () => JSON.stringify(payload)) {
    const file = new File([JSON.stringify(payload)], 'test.json');
    Object.defineProperty(file, 'text', { value: read });
    const view = render(<input aria-label="Load" type="file" onChange={result.current.handleLoadJsonFile} />);
    await act(async () => {
      fireEvent.change(view.getByLabelText('Load'), { target: { files: [file] } });
    });
    view.unmount();
  }
  return { result, unmount, upload };
}

it('retains edits and replaces stale success messages on rejected schema, data or state', async () => {
  const { result, upload } = workspace();
  await upload(inputs);
  expect(result.current.shareStatus?.kind).toBe('ok');
  act(() => {
    result.current.wt.setValue('note', 'live edit');
  });
  const { schemaText, dataText, wt } = result.current;
  const revision = wt.engine.getCompileRevision();
  for (const payload of [
    { ...inputs, schema: { foo: { rule: 'missing + 1' } } },
    { ...inputs, data: { unknown: 'bad' } },
    {
      ...inputs,
      mode: ShareMode.State,
      state: { version: 2, values: { note: {} }, rowKeys: {}, errors: {}, order: {}, presentContainers: [] },
    },
  ]) {
    await upload(payload);
    expect(result.current.shareStatus?.kind).toBe('error');
    expect(result.current.wt.engine.getCompileRevision()).toBe(revision);
    expect(result.current.wt.getValue('note')).toBe('live edit');
    expect(result.current.schemaText).toBe(schemaText);
    expect(result.current.dataText).toBe(dataText);
  }
});

it('ignores superseded file reads and reads that outlive newer edits', async () => {
  const { result, upload } = workspace();
  await upload(inputs);
  for (const edit of ['upload', 'form', 'schema', 'data']) {
    const pending = delayedRead();
    await upload(inputs, pending.read);
    if (edit === 'upload') await upload({ ...inputs, data: { note: 'second' } });
    if (edit === 'form')
      act(() => {
        result.current.wt.setValue('note', 'latest');
      });
    if (edit === 'schema') act(() => result.current.handleSchemaChange('{'));
    if (edit === 'data') act(() => result.current.setDataText('edited'));
    const { schemaText, dataText, shareStatus, wt } = result.current;
    const revision = wt.engine.getCompileRevision();
    await act(async () => pending.finish(JSON.stringify({ ...inputs, data: { note: 'stale' } })));
    expect(wt.engine.getCompileRevision()).toBe(revision);
    expect(wt.getValue('note')).toBe(edit === 'upload' ? 'second' : 'latest');
    expect(result.current.schemaText).toBe(schemaText);
    expect(result.current.dataText).toBe(dataText);
    expect(result.current.shareStatus).toBe(shareStatus);
  }
});

it('cancels pending schema edits when a file replaces the workspace', async () => {
  vi.useFakeTimers();
  const { result, upload } = workspace();
  await upload(inputs);
  act(() => result.current.handleSchemaChange(JSON.stringify({ stale: { value: 42 } })));
  await upload({ ...inputs, data: { note: 'replacement' } });
  act(() => {
    vi.advanceTimersByTime(SCHEMA_COMPILE_DEBOUNCE_MS);
  });
  expect(result.current.wt.getValue('note')).toBe('replacement');
  expect(JSON.parse(result.current.schemaText)).toEqual(inputs.schema);
  expect(result.current.shareStatus?.kind).toBe('ok');
});

it.each([true, false])('pauses schema compilation while reading a file (valid %s)', async (valid) => {
  vi.useFakeTimers();
  const { result, upload } = workspace();
  await upload(inputs);
  act(() => result.current.handleSchemaChange(JSON.stringify({ edited: { value: 42 } })));
  const pending = delayedRead();
  const newer = { ...inputs, data: { note: 'replacement' } };
  await upload(newer, pending.read);
  act(() => {
    vi.advanceTimersByTime(SCHEMA_COMPILE_DEBOUNCE_MS);
  });
  expect(result.current.shareStatus).toBeNull();
  expect(result.current.wt.getValue('note')).toBe(inputs.data.note);

  await act(async () => pending.finish(JSON.stringify(valid ? newer : { ...newer, data: { unknown: true } })));
  act(() => {
    vi.advanceTimersByTime(SCHEMA_COMPILE_DEBOUNCE_MS);
  });
  expect(result.current.shareStatus?.kind).toBe(valid ? 'ok' : 'error');
  if (valid) expect(result.current.wt.getValue('note')).toBe(newer.data.note);
  else expect(result.current.wt.getValue('edited')).toBe(42);
});

it('keeps form changes made while an upload has paused a schema edit', async () => {
  vi.useFakeTimers();
  const { result, upload } = workspace();
  await upload(inputs);
  act(() => result.current.handleSchemaChange(JSON.stringify({ stale: { value: 42 } })));
  const pending = delayedRead();
  await upload(inputs, pending.read);
  act(() => result.current.wt.setValue('note', 'latest'));
  await act(async () => pending.finish(JSON.stringify(inputs)));
  act(() => {
    vi.advanceTimersByTime(SCHEMA_COMPILE_DEBOUNCE_MS);
  });
  expect(result.current.wt.getValue('note')).toBe('latest');
});

it.each([false, true])('clears scheduled schema work on unmount (pending upload %s)', async (reading) => {
  vi.useFakeTimers();
  const { result, unmount, upload } = workspace();
  act(() => result.current.handleSchemaChange(JSON.stringify({ stale: { value: 42 } })));
  const pending = delayedRead();
  if (reading) await upload(inputs, pending.read);
  unmount();
  await act(async () => pending.finish(JSON.stringify(inputs)));
  expect(vi.getTimerCount()).toBe(0);
});
