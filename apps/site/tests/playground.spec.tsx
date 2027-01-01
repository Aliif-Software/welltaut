import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  CommandOrigin,
  CommandType,
  ErrorCode,
  importStructuredData,
  SchemaLintCode,
  toStructuredData,
  WtEngine,
  WtValidation,
} from '@welltaut/core';
import { compileJsonSchema } from '@welltaut/json-schema';
import { WtFocusController } from '@welltaut/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createInvoiceSchema } from '../../shared/invoice-schema';
import { focusIssueTarget } from '../../shared/issue-focus';
import { compileAnySchema } from '../../shared/playground/compile';
import {
  PLAYGROUND_VERSION_LABEL,
  PLAYGROUND_VERSION_NOTE,
  PresetId,
  SHARE_MAX_COMPRESSED_BYTES,
  SHARE_MAX_DECOMPRESSED_BYTES,
  SHARE_PAYLOAD_VERSION,
  SchemaFormat,
  ShareMode,
} from '../../shared/playground/constants';
import { createDeterministicEngineConfig } from '../../shared/playground/determinism';
import { getPresetById, getPresetsByFormat, PLAYGROUND_PRESETS } from '../../shared/playground/presets';
import {
  collectObjectScopes,
  collectSchemaFieldPaths,
  nativeSchemaToViewModel,
} from '../../shared/playground/schema-utils';
import { decodeShareHash, encodeSharePayload, parseUploadedPayload } from '../../shared/playground/share';
import { CodeEditor } from '../src/playground/CodeEditor';
import { PlaygroundWorkspace } from '../src/playground/PlaygroundWorkspace';

afterEach(() => {
  cleanup();
});

it('highlights JSON keys, values, and punctuation in the schema editor', () => {
  render(<CodeEditor ariaLabel="Schema" value={'{"type":"string","minLength":1,"readOnly":true,"default":null}'} />);
  const tokens = screen.getByLabelText('Schema').querySelectorAll('.cm-line span');
  const tokenClasses = new Map(Array.from(tokens, (token) => [token.textContent, token.className]));
  const classes = ['{', '"type"', '"string"', '1', 'true'].map((token) => tokenClasses.get(token));
  expect(classes.every(Boolean)).toBe(true);
  expect(new Set(classes).size).toBe(classes.length);
  expect(tokenClasses.get('null')).toBe(tokenClasses.get('true'));
});

describe('playground presets', () => {
  it('compiles all built-in JSON Schema and native WellTaut presets cleanly', () => {
    expect(PLAYGROUND_PRESETS).toHaveLength(7);
    expect(getPresetsByFormat(SchemaFormat.JsonSchema)).toHaveLength(5);
    expect(getPresetsByFormat(SchemaFormat.WellTaut)).toHaveLength(2);

    for (const preset of PLAYGROUND_PRESETS) {
      const engine = new WtEngine(createDeterministicEngineConfig(preset.id));
      if (preset.schemaFormat === SchemaFormat.JsonSchema) {
        const compiled = compileJsonSchema(preset.schema);
        expect(compiled.ok, `Preset ${preset.id} failed to compile`).toBe(true);
        if (!compiled.ok) continue;

        const checkIssues = compiled.value.check(preset.data);
        expect(checkIssues, `Preset ${preset.id} data failed JSON Schema check`).toEqual([]);
        engine.compile(compiled.value.coreSchema);
      } else {
        engine.compile(preset.schema);
      }

      importStructuredData(engine, preset.data, { mode: 'replace' });
      const output = toStructuredData(engine);
      expect(output).toBeDefined();
      engine.destroy();
    }
  });

  it('computes native AuthoringSchema invoice totals with DECIMAL precision', () => {
    const preset = getPresetById(PresetId.NativeInvoice);
    expect(preset.schemaFormat).toBe(SchemaFormat.WellTaut);
    if (preset.schemaFormat !== SchemaFormat.WellTaut) return;
    const engine = new WtEngine(createDeterministicEngineConfig('native-inv'));
    engine.compile(preset.schema);
    importStructuredData(engine, preset.data, { mode: 'replace' });

    const output = toStructuredData(engine);
    expect(output.subtotal).toBe('225.5');
    expect(output.grandTotal).toBe('202.95');
    engine.destroy();
  });

  it('computes exact canonical decimal subtotal "0.3" from "0.1" + "0.2"', () => {
    const preset = getPresetById(PresetId.DecimalInvoice);
    const compiled = compileJsonSchema(preset.schema);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const engine = new WtEngine(createDeterministicEngineConfig('decimal-test'));
    engine.compile(compiled.value.coreSchema);
    importStructuredData(engine, preset.data, { mode: 'replace' });

    const output = toStructuredData(engine);
    expect(output.subtotal).toBe('0.3');
    expect(output.grandTotal).toBe('0.3');
    engine.destroy();
  });

  it('lints transformed AuthoringSchema identically to an equivalent flat WtSchema', () => {
    const flatResult = compileAnySchema(
      {
        total: { rule: 'missing + 1' },
      },
      SchemaFormat.WellTaut,
    );
    const authoringResult = compileAnySchema(
      {
        version: '3.0',
        fields: {
          total: { type: 'computed', rule: 'missing + 1' },
        },
      },
      SchemaFormat.WellTaut,
    );

    expect(flatResult.ok).toBe(true);
    expect(authoringResult.ok).toBe(true);
    if (!flatResult.ok || !authoringResult.ok) return;

    expect(flatResult.state.lintDiagnostics.some((issue) => issue.code === SchemaLintCode.UndefinedDependency)).toBe(
      true,
    );
    expect(
      authoringResult.state.lintDiagnostics.some((issue) => issue.code === SchemaLintCode.UndefinedDependency),
    ).toBe(true);
    expect(
      authoringResult.state.lintDiagnostics.some(
        (issue) => issue.code === SchemaLintCode.InvalidFieldMetadata && issue.path === 'version',
      ),
    ).toBe(false);
  });

  it('handles bounded MATCH() stress input without hanging', () => {
    const preset = getPresetById(PresetId.BoundedMatch);
    const compiled = compileJsonSchema(preset.schema);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok || !preset.stressTest) return;

    const engine = new WtEngine(createDeterministicEngineConfig('match-test'));
    const validation = new WtValidation(engine);
    engine.compile(compiled.value.coreSchema);
    importStructuredData(engine, preset.data, { mode: 'replace' });

    engine.dispatch({
      type: CommandType.SetValue,
      path: preset.stressTest.fieldPath,
      payload: preset.stressTest.input,
      origin: CommandOrigin.User,
    });

    const status = validation.getValidationStatus({});
    expect(status.issues.some((issue) => issue.path === preset.stressTest?.fieldPath)).toBe(true);
    engine.destroy();
  });
});

describe('playground URL hash sharing', () => {
  it('round-trips inputs mode payload', async () => {
    const preset = getPresetById(PresetId.BlankStarter);
    const encoded = await encodeSharePayload({
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.Inputs,
      preset: preset.id,
      schema: preset.schema,
      data: preset.data,
    });

    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    const decoded = await decodeShareHash(encoded.hash);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    expect(decoded.payload.mode).toBe(ShareMode.Inputs);
    expect(decoded.payload.preset).toBe(PresetId.BlankStarter);
    if (decoded.payload.mode === ShareMode.Inputs) {
      expect(decoded.payload.data).toEqual(preset.data);
    }
  });

  it('round-trips exact state mode payload', async () => {
    const preset = getPresetById(PresetId.ConditionalVisibility);
    const compiled = compileJsonSchema(preset.schema);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const engine = new WtEngine(createDeterministicEngineConfig('share-state'));
    engine.compile(compiled.value.coreSchema);
    importStructuredData(engine, preset.data, { mode: 'replace' });
    const snapshot = engine.exportState();
    engine.destroy();

    const encoded = await encodeSharePayload({
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.State,
      preset: preset.id,
      schema: preset.schema,
      state: snapshot,
    });

    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    const decoded = await decodeShareHash(encoded.hash);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    expect(decoded.payload.mode).toBe(ShareMode.State);
    if (decoded.payload.mode === ShareMode.State) {
      expect(decoded.payload.state.schemaVersion).toBe(snapshot.schemaVersion);
    }
  });

  it('rejects malformed, truncated, and oversized hashes safely', async () => {
    const truncated = await decodeShareHash('#pg=');
    expect(truncated.ok).toBe(false);

    const badPrefix = await decodeShareHash('#pg=x.abc');
    expect(badPrefix.ok).toBe(false);

    const badBase64 = await decodeShareHash('#pg=u.!!!not-base64!!!');
    expect(badBase64.ok).toBe(false);

    const encodeRaw = (payload: unknown) =>
      `#pg=u.${btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;

    const badStateVersion = await decodeShareHash(
      encodeRaw({
        v: SHARE_PAYLOAD_VERSION,
        mode: ShareMode.State,
        preset: PresetId.BlankStarter,
        state: { version: 99, values: {}, errors: {} },
      }),
    );
    expect(badStateVersion.ok).toBe(false);
    if (!badStateVersion.ok) expect(badStateVersion.reason).toBe('invalid');

    const incompleteV2State = await decodeShareHash(
      encodeRaw({
        v: SHARE_PAYLOAD_VERSION,
        mode: ShareMode.State,
        preset: PresetId.BlankStarter,
        state: { version: 2, values: {}, errors: {} },
      }),
    );
    expect(incompleteV2State.ok).toBe(false);
    if (!incompleteV2State.ok) expect(incompleteV2State.reason).toBe('invalid');

    const invalidV1Values = await decodeShareHash(
      encodeRaw({
        v: SHARE_PAYLOAD_VERSION,
        mode: ShareMode.State,
        preset: PresetId.BlankStarter,
        state: { version: 1, values: 'bad', errors: {} },
      }),
    );
    expect(invalidV1Values.ok).toBe(false);
    if (!invalidV1Values.ok) expect(invalidV1Values.reason).toBe('invalid');

    const oversized = await decodeShareHash(
      `#pg=u.${'A'.repeat(Math.ceil((SHARE_MAX_COMPRESSED_BYTES * 4) / 3) + 100)}`,
    );
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) {
      expect(oversized.reason).toBe('oversized');
    }
  });
});

describe('PlaygroundWorkspace integration', () => {
  it('shows dirty indicator instead of clobbering Data JSON when editing Live Form', () => {
    render(<PlaygroundWorkspace initialPresetId={PresetId.BlankStarter} />);

    // Edit a field in the Live Form
    const titleInput = screen.getByLabelText(/^Title/);
    fireEvent.change(titleInput, { target: { value: 'Updated from form' } });

    // Data tab should mark dirty from form rather than auto-overwriting editor text
    expect(screen.getByTestId('data-dirty-badge')).toBeTruthy();

    // Switch to Data tab and explicitly Sync from Form
    fireEvent.click(screen.getByTestId('input-tab-data'));
    fireEvent.click(screen.getByTestId('sync-from-form-btn'));
    expect(screen.queryByTestId('data-dirty-badge')).toBeNull();
  });

  it('switches to native WellTaut schema mode and shows check() as N/A', () => {
    render(<PlaygroundWorkspace initialPresetId={PresetId.BlankStarter} />);

    fireEvent.click(screen.getByTestId('format-welltaut'));
    fireEvent.click(screen.getByTestId('output-tab-validation'));

    expect(screen.getByTestId('json-schema-check-panel').textContent).toContain('N/A');
    expect(screen.getByTestId('json-schema-check-panel').textContent).toContain(
      'Not applicable in WellTaut Native Schema mode',
    );
  });

  it('reorders collection rows in presentation order when clicking Up and Down', () => {
    render(<PlaygroundWorkspace initialPresetId={PresetId.DecimalInvoice} />);

    const getDescriptions = () =>
      screen.getAllByLabelText(/^Description/).map((input) => (input as HTMLInputElement).value);

    expect(getDescriptions()).toEqual(['Decimal dime item', 'Decimal twenty-cent item']);

    fireEvent.click(screen.getByRole('button', { name: 'Move row 1 down' }));
    expect(getDescriptions()).toEqual(['Decimal twenty-cent item', 'Decimal dime item']);

    fireEvent.click(screen.getByRole('button', { name: 'Move row 2 up' }));
    expect(getDescriptions()).toEqual(['Decimal dime item', 'Decimal twenty-cent item']);
  });

  it('displays separate JSON Schema check() and WtValidation panels', () => {
    render(<PlaygroundWorkspace initialPresetId={PresetId.BoundedMatch} />);

    fireEvent.click(screen.getByTestId('output-tab-validation'));
    expect(screen.getByTestId('json-schema-check-panel')).toBeTruthy();
    expect(screen.getByTestId('wt-validation-panel')).toBeTruthy();
  });

  it('stages preview edits, discards without mutating state, and applies cleanly', () => {
    render(<PlaygroundWorkspace initialPresetId={PresetId.ScopedPreview} />);

    fireEvent.click(screen.getByTestId('output-tab-validation'));
    fireEvent.click(screen.getByTestId('load-sample-preview'));

    // Projected validation should show budget exceeded issue before applying
    expect(screen.getByText(/Projected issues \(1\)/)).toBeTruthy();
    expect(screen.getByText(/Committed issues \(0\)/)).toBeTruthy();

    // Discard leaves committed state untouched
    fireEvent.click(screen.getByTestId('preview-discard'));
    expect(screen.getByTestId('preview-apply')).toHaveProperty('disabled', true);

    // Stage again and Apply
    fireEvent.click(screen.getByTestId('load-sample-preview'));
    fireEvent.click(screen.getByTestId('preview-apply'));
    expect(screen.getByTestId('preview-apply')).toHaveProperty('disabled', true);
    expect(screen.getByText(/Order estimate exceeds billing budget/)).toBeTruthy();
  });

  it('round-trips the full native invoiceSchema payload without stream deadlock', async () => {
    const schema = createInvoiceSchema('2026-01-15');
    const encoded = await encodeSharePayload({
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.Inputs,
      schemaFormat: SchemaFormat.WellTaut,
      preset: PresetId.NativeInvoice,
      schema,
      data: {
        customerName: 'Acme Corporation',
        customerEmail: 'billing@acme.com',
        invoiceDate: '2026-01-15',
        discountRate: '0',
        taxExempt: false,
        taxRate: '0.08',
        notes: 'Test note',
        items: [{ description: 'Web Dev', quantity: 10, unitPrice: '150' }],
      },
    });
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    const decoded = await decodeShareHash(encoded.hash);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.payload.schemaFormat).toBe(SchemaFormat.WellTaut);
  });

  it('round-trips a 24-row table using columnar compaction', async () => {
    const preset = getPresetById(PresetId.DecimalInvoice);
    const items = Array.from({ length: 24 }, (_, idx) => ({
      description: `Line item #${idx + 1}`,
      unitPrice: String((idx + 1) * 10),
      qty: (idx % 5) + 1,
    }));
    const data = {
      invoiceNumber: 'INV-BULK-24',
      taxRate: '0.08',
      discount: '0',
      items,
    };
    const encoded = await encodeSharePayload({
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.Inputs,
      schemaFormat: SchemaFormat.JsonSchema,
      preset: preset.id,
      schema: preset.schema,
      data,
    });
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    const decoded = await decodeShareHash(encoded.hash);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok || decoded.payload.mode !== ShareMode.Inputs) return;
    expect(decoded.payload.data).toEqual(data);
  });

  it('round-trips inputs mode payload with welltaut schemaFormat', async () => {
    const preset = getPresetById(PresetId.NativeFlat);
    const encoded = await encodeSharePayload({
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.Inputs,
      schemaFormat: SchemaFormat.WellTaut,
      preset: preset.id,
      schema: preset.schema,
      data: preset.data,
    });

    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    const decoded = await decodeShareHash(encoded.hash);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    expect(decoded.payload.schemaFormat).toBe(SchemaFormat.WellTaut);
    expect(decoded.payload.preset).toBe(PresetId.NativeFlat);
  });

  it('shows inline error banner on malformed URL hash and falls back cleanly', async () => {
    render(<PlaygroundWorkspace initialHash="#pg=u.%%%invalid%%%" />);

    await waitFor(() => {
      expect(screen.getByTestId('share-status-banner')).toBeTruthy();
    });
    expect(screen.getByTestId('share-status-banner').textContent).toContain('Invalid share link');
  });

  it('restricts validation to collection rows and forgets scopes missing from the next preset', () => {
    render(<PlaygroundWorkspace />);
    const discount = document.querySelector('input[data-wt-path="discount"]');
    if (!discount) throw new Error('Missing discount');
    fireEvent.change(discount, { target: { value: '-' } });
    fireEvent.click(screen.getByTestId('output-tab-validation'));
    const panel = screen.getByTestId('wt-validation-panel');
    expect(panel.textContent).toContain('discount');
    fireEvent.click(screen.getByLabelText('Validation scope'));
    fireEvent.click(screen.getByRole('button', { name: 'items' }));
    expect(panel.textContent).not.toContain('discount');
    expect(panel.textContent).toContain('All runtime validation rules pass');
    for (const name of ['Conditional Visibility', 'Exact Decimal Invoice']) {
      fireEvent.click(screen.getByTestId('preset-selector'));
      fireEvent.click(screen.getByRole('button', { name }));
    }
    expect(screen.getByLabelText('Validation scope').textContent).toContain('whole form');
  });

  it('distinguishes object and collection scopes in native schemas', () => {
    const view = nativeSchemaToViewModel({
      version: '1',
      fields: {
        group: { type: 'object', fields: { x: { type: 'text' } } },
        items: { type: 'collection', collection: { itemSchema: { version: '1', fields: { y: { type: 'text' } } } } },
      },
    });
    expect(collectObjectScopes(view)).toEqual([
      { path: 'group', kind: 'object' },
      { path: 'items', kind: 'collection' },
    ]);
  });

  it('defers focus across tab changes through the real requestFocus contract and skips unavailable causes', async () => {
    render(<PlaygroundWorkspace />);

    // Clear items[0].qty to trigger an evaluation issue with causePaths: ['items[0].qty'].
    const qtyInput = document.querySelector<HTMLInputElement>('input[data-wt-path="items[0].qty"]');
    expect(qtyInput).toBeTruthy();
    if (!qtyInput) return;
    fireEvent.change(qtyInput, { target: { value: '' } });

    // Switch away to Validation & Preview tab so Live Form fields unmount.
    fireEvent.click(screen.getByTestId('output-tab-validation'));
    await waitFor(() => {
      expect(screen.getByTestId('wt-validation-panel')).toBeTruthy();
    });

    // Clicking the cause button requests deferred focus and switches to Live Form.
    const causeButton = screen.getByTestId('wt-validation-panel').querySelectorAll('button');
    const targetBtn = Array.from(causeButton).find((btn) => btn.textContent?.includes('cause: items[0].qty'));
    expect(targetBtn).toBeTruthy();
    if (!targetBtn) return;
    fireEvent.click(targetBtn);

    await waitFor(() => {
      const focused = document.activeElement;
      expect(focused?.getAttribute('data-wt-path')).toBe('items[0].qty');
    });
  });

  it('cancels deferred focus on user intent and rejects reused sparse row slots', async () => {
    const engine = new WtEngine();
    engine.compile({
      computedOnly: { rule: '1 + 2' },
      items: {
        collection: {
          itemSchema: {
            qty: { value: 1 },
          },
        },
      },
    });
    engine.appendItem('items', { qty: 1 });
    const controller = new WtFocusController();
    controller.attach(engine);

    // Fallback skips computedOnly (unavailable) and picks items[0].qty (pending).
    const fallback = focusIssueTarget(
      {
        kind: 'evaluation',
        path: 'computedOnly',
        error: { code: ErrorCode.EvalTypeMismatch, message: 'boom' },
        causePaths: ['computedOnly', 'items[0].qty'],
      },
      (candidate) => controller.requestFocus(candidate),
    );
    expect(fallback).toEqual({ path: 'items[0].qty', outcome: 'pending' });

    // Removing and recreating slot 0 invalidates the pending request.
    engine.removeItem('items', 0);
    engine.importState({
      version: 2,
      values: { 'items[0].qty': 5 },
      errors: {},
      rowKeys: { items: [{ key: 'reused-key', index: 0 }] },
      order: { items: ['reused-key'] },
      presentContainers: ['items'],
    });
    const input = document.createElement('input');
    document.body.append(input);
    const unregisterInput = controller.registerTarget('items[0].qty', input, engine);
    expect(document.activeElement).not.toBe(input);

    // Once mounted with a registered target, immediate requestFocus focuses it.
    expect(controller.requestFocus('items[0].qty')).toBe('focused');
    expect(document.activeElement).toBe(input);
    unregisterInput();
    input.remove();

    // Armed user intent cancels a subsequent pending request.
    const freshEl = document.createElement('input');
    document.body.append(freshEl);
    expect(controller.requestFocus('items[0].qty')).toBe('pending');
    await Promise.resolve();
    fireEvent.pointerDown(document.body);
    controller.registerTarget('items[0].qty', freshEl, engine);
    expect(document.activeElement).not.toBe(freshEl);

    freshEl.remove();
    controller.dispose();
    engine.destroy();
  });

  it('shows clean Share Link styling, plain copy status, and version parity note', async () => {
    expect(PLAYGROUND_VERSION_LABEL).toContain('0.3.1');
    expect(PLAYGROUND_VERSION_LABEL).toContain('0.0.1');
    expect(PLAYGROUND_VERSION_NOTE).toContain('Same rules and results');

    const originalClipboard = navigator.clipboard;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    try {
      render(<PlaygroundWorkspace />);
      const shareBtn = screen.getByTestId('share-link-btn');
      expect(shareBtn.getAttribute('aria-pressed')).toBeNull();
      expect(shareBtn.className).not.toContain('bg-brand ');
      expect(shareBtn.className).toContain('bg-surface');
      expect(screen.getByTestId('playground-version-note').textContent).toBe(PLAYGROUND_VERSION_NOTE);

      fireEvent.click(shareBtn);
      await waitFor(() => {
        expect(screen.getByTestId('share-status-banner').textContent).toBe('Share link copied.');
      });
      expect(writeText).toHaveBeenCalledTimes(1);

      writeText.mockRejectedValueOnce(new Error('denied'));
      fireEvent.click(shareBtn);
      await waitFor(() => {
        expect(screen.getByTestId('share-status-banner').textContent).toBe('Share link updated in the address bar.');
      });
    } finally {
      Object.defineProperty(navigator, 'clipboard', { value: originalClipboard, configurable: true });
    }
  });

  it('hardens share encoding/decoding against __proto__, deep nesting, literal $t arrays, cyclic data, and byte limits', async () => {
    expect(PLAYGROUND_VERSION_LABEL).not.toContain('undefined');

    const literalTable = ['$t', ['a'], [[1]]];
    const protoRow = JSON.parse('{"__proto__":{"polluted":true},"v":1}') as Record<string, unknown>;
    const protoRowTwo = JSON.parse('{"__proto__":{"polluted":false},"v":2}') as Record<string, unknown>;
    const encoded = await encodeSharePayload({
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.Inputs,
      preset: PresetId.NativeInvoice,
      data: { raw: literalTable, rows: [protoRow, protoRowTwo] },
    });
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    const decoded = await decodeShareHash(encoded.hash);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.payload.schemaFormat).toBe(SchemaFormat.WellTaut);
    if (decoded.payload.mode === ShareMode.Inputs) {
      expect(decoded.payload.data.raw).toEqual(literalTable);
      const rows = decoded.payload.data.rows as Record<string, unknown>[];
      expect(Object.hasOwn(rows[0] ?? {}, '__proto__')).toBe(true);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    }

    const encodeRaw = (payload: unknown) =>
      `#pg=u.${btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
    let deep: unknown = 1;
    for (let i = 0; i < 100; i += 1) deep = [deep];
    const deepDecoded = await decodeShareHash(
      encodeRaw({
        v: SHARE_PAYLOAD_VERSION,
        mode: ShareMode.Inputs,
        preset: PresetId.BlankStarter,
        data: { deep },
      }),
    );
    expect(deepDecoded.ok).toBe(false);

    const mismatchedRow = await decodeShareHash(
      encodeRaw({
        v: SHARE_PAYLOAD_VERSION,
        mode: ShareMode.Inputs,
        preset: PresetId.BlankStarter,
        data: { rows: ['$t', ['a', 'b'], [[1]]] },
      }),
    );
    expect(mismatchedRow.ok).toBe(false);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const cyclicEncoded = await encodeSharePayload({
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.Inputs,
      preset: PresetId.BlankStarter,
      data: cyclic,
    });
    expect(cyclicEncoded.ok).toBe(false);

    const multiByte = '😀'.repeat(Math.ceil(SHARE_MAX_DECOMPRESSED_BYTES / 4) + 1);
    expect(multiByte.length).toBeLessThan(SHARE_MAX_DECOMPRESSED_BYTES);
    expect(parseUploadedPayload(JSON.stringify({ s: multiByte })).ok).toBe(false);

    const malformedNative = compileAnySchema(
      { version: '3.0', fields: { items: { type: 'collection', collection: null } } } as never,
      SchemaFormat.WellTaut,
    );
    expect(malformedNative.ok).toBe(false);

    const bigStr = 'x'.repeat(100_000);
    let sharedBig: unknown = [bigStr];
    for (let i = 0; i < 15; i += 1) sharedBig = [sharedBig, sharedBig];
    expect(
      (
        await encodeSharePayload({
          v: SHARE_PAYLOAD_VERSION,
          mode: ShareMode.Inputs,
          preset: PresetId.BlankStarter,
          data: { sharedBig },
        })
      ).ok,
    ).toBe(false);

    const sparse: unknown[] = [];
    sparse.length = 200_000;
    sparse[0] = 1;
    expect(
      (
        await encodeSharePayload({
          v: SHARE_PAYLOAD_VERSION,
          mode: ShareMode.Inputs,
          preset: PresetId.BlankStarter,
          data: { sparse },
        })
      ).ok,
    ).toBe(false);

    const sharedLeaf = [[1]];
    let deepBranch: unknown = sharedLeaf;
    for (let i = 0; i < 63; i += 1) deepBranch = [deepBranch];
    expect(
      (
        await encodeSharePayload({
          v: SHARE_PAYLOAD_VERSION,
          mode: ShareMode.Inputs,
          preset: PresetId.BlankStarter,
          data: { a: sharedLeaf, b: deepBranch },
        })
      ).ok,
    ).toBe(false);

    expect(
      (
        await encodeSharePayload({
          v: SHARE_PAYLOAD_VERSION,
          mode: ShareMode.Inputs,
          preset: PresetId.BlankStarter,
          data: { d: new Date('2026-01-15T00:00:00Z') },
        })
      ).ok,
    ).toBe(true);
    const emptyCols = await decodeShareHash(
      encodeRaw({
        v: SHARE_PAYLOAD_VERSION,
        mode: ShareMode.Inputs,
        preset: PresetId.BlankStarter,
        data: { r: ['$t', [], [[], []]] },
      }),
    );
    expect(emptyCols.ok).toBe(false);
    const dupCols = await decodeShareHash(
      encodeRaw({
        v: SHARE_PAYLOAD_VERSION,
        mode: ShareMode.Inputs,
        preset: PresetId.BlankStarter,
        data: { r: ['$t', ['a', 'a'], [[1, 2]]] },
      }),
    );
    expect(dupCols.ok).toBe(false);
    const badFormat = await decodeShareHash(
      encodeRaw({
        v: SHARE_PAYLOAD_VERSION,
        mode: ShareMode.Inputs,
        preset: PresetId.BlankStarter,
        schemaFormat: 'yaml',
        data: {},
      }),
    );
    expect(badFormat.ok).toBe(false);

    const vmNullOpt = nativeSchemaToViewModel({
      version: '3.0',
      fields: {
        s: {
          type: 'select',
          ui: {
            options: [
              null,
              'bad',
              Object.create({ value: 'inherited' }),
              { value: {} },
              { value: NaN },
              { label: 'OK', value: 'ok' },
            ],
          },
        },
        g: { type: 'object', fields: { inner: { type: 'text' } } },
      },
    } as never);
    expect(vmNullOpt.properties?.s?.enum).toEqual(['ok']);
    expect(vmNullOpt.properties?.g?.type).toBe('object');

    for (const rule of ['  ', 1, {}]) {
      const model = nativeSchemaToViewModel({ a: { rule } } as never);
      expect(model.properties?.a?.readOnly).toBeUndefined();
      expect(model.properties?.a?.['x-welltaut']?.rule).toBeUndefined();
    }
    const flatProto = nativeSchemaToViewModel(JSON.parse('{"__proto__":{"value":1}}') as never);
    expect(Object.hasOwn(flatProto.properties ?? {}, '__proto__')).toBe(true);
    expect(collectObjectScopes({ properties: { a: null } } as never)).toEqual([]);
    const cyclicView: Record<string, unknown> = { type: 'object' };
    cyclicView.properties = { self: cyclicView };
    expect(collectSchemaFieldPaths(cyclicView as never)).toEqual([]);
  });
});
