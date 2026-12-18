import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  CommandOrigin,
  CommandType,
  importStructuredData,
  toStructuredData,
  WtEngine,
  WtValidation,
} from '@welltaut/core';
import { compileJsonSchema } from '@welltaut/json-schema';
import { afterEach, describe, expect, it } from 'vitest';

import {
  PresetId,
  SHARE_MAX_COMPRESSED_BYTES,
  SHARE_PAYLOAD_VERSION,
  SchemaFormat,
  ShareMode,
} from '../../../shared/playground/constants';
import { createDeterministicEngineConfig } from '../../../shared/playground/determinism';
import {
  getPresetById,
  getPresetsByFormat,
  PLAYGROUND_PRESETS,
} from '../../../shared/playground/presets';
import { decodeShareHash, encodeSharePayload } from '../../../shared/playground/share';
import { PlaygroundWorkspace } from '../src/playground/PlaygroundWorkspace';

afterEach(() => {
  cleanup();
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
        engine.compile(preset.schema as unknown as Parameters<WtEngine['compile']>[0]);
      }

      importStructuredData(engine, preset.data, { mode: 'replace' });
      const output = toStructuredData(engine);
      expect(output).toBeDefined();
      engine.destroy();
    }
  });

  it('computes native AuthoringSchema invoice totals with DECIMAL precision', () => {
    const preset = getPresetById(PresetId.NativeInvoice);
    const engine = new WtEngine(createDeterministicEngineConfig('native-inv'));
    engine.compile(preset.schema as unknown as Parameters<WtEngine['compile']>[0]);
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
});
