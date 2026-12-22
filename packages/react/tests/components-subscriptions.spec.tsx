// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CommandType, WtEngine, ErrorCode, HiddenValueBehavior } from '@welltaut/core';
import { memo } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WtField, WtForm, useWtFormContext } from '../src/ui';
import { useWtEngine } from '../src/use-wt-engine';

afterEach(cleanup);

describe('WtForm lazy getters and static-children subscription isolation', () => {
  it('does not call blackboard.snapshot() or evaluateVisibility() on ordinary field edits unless read', () => {
    let capturedEngine: ReturnType<typeof useWtEngine> | null = null;
    let fieldRenders = 0;

    const NameField = memo(function NameField() {
      fieldRenders += 1;
      return <WtField path="name" label="Name" />;
    });

    function DirectHarness() {
      const wt = useWtEngine({
        name: { value: 'Ada' },
        greeting: { rule: 'CONCAT("Hello ", name)' },
      });
      capturedEngine = wt;
      return <WtField engine={wt} path="name" label="Direct Name" />;
    }

    const origGetBlackboard = WtEngine.prototype.getBlackboard;
    const blackboardSnapshotSpy = vi.fn();
    const getBlackboardSpy = vi.spyOn(WtEngine.prototype, 'getBlackboard').mockImplementation(function (
      this: WtEngine,
    ) {
      const bb = origGetBlackboard.call(this);
      const origSnapshot = bb.snapshot.bind(bb);
      return {
        ...bb,
        snapshot: () => {
          blackboardSnapshotSpy();
          return origSnapshot();
        },
      };
    });
    const visibilitySpy = vi.spyOn(WtEngine.prototype, 'evaluateVisibility');

    try {
      const { unmount } = render(<DirectHarness />);
      if (!capturedEngine) throw new Error('Expected captured engine');
      const hookEngine: ReturnType<typeof useWtEngine> = capturedEngine;

      // Neither initial render nor ordinary field edits call snapshot() or evaluateVisibility()
      fireEvent.change(screen.getByLabelText('Direct Name'), { target: { value: 'Grace' } });
      fireEvent.change(screen.getByLabelText('Direct Name'), { target: { value: 'Alan' } });

      expect(blackboardSnapshotSpy).not.toHaveBeenCalled();
      expect(visibilitySpy).not.toHaveBeenCalled();

      // Reading lazy getters computes once per version and caches subsequent reads
      const snap1 = hookEngine.snapshot;
      const snap2 = hookEngine.snapshot;
      expect(snap1).toBe(snap2);
      expect(snap1['greeting']).toEqual({ kind: 'value', value: 'Hello Alan' });
      expect(blackboardSnapshotSpy).toHaveBeenCalledTimes(1);

      const vis1 = hookEngine.visibility;
      const vis2 = hookEngine.visibility;
      expect(vis1).toBe(vis2);
      expect(vis1['name']).toBe(true);
      expect(visibilitySpy).toHaveBeenCalledTimes(1);

      unmount();

      // Verify static <WtForm> children also avoid snapshot() / evaluateVisibility() and keep NameField isolated
      let staticHostRenders = 0;
      const StaticChild = memo(function StaticChild() {
        staticHostRenders += 1;
        return <NameField />;
      });

      render(
        <WtForm schema={{ name: { value: 'Ada' } }} onValidSubmit={() => {}}>
          <StaticChild />
        </WtForm>,
      );

      expect(staticHostRenders).toBe(1);
      expect(fieldRenders).toBe(1);
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Linus' } });
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Linus');
      expect(staticHostRenders).toBe(1);
      expect(fieldRenders).toBe(1);
      expect(blackboardSnapshotSpy).toHaveBeenCalledTimes(1);
      expect(visibilitySpy).toHaveBeenCalledTimes(1);
    } finally {
      getBlackboardSpy.mockRestore();
      visibilitySpy.mockRestore();
    }
  });

  it('skips whole-store re-renders for static JSX children while render-prop children receive updates', async () => {
    let staticShellRenders = 0;
    let submittedName: unknown;
    let submittedChangeSetName: unknown;
    let submittedValidations: ReadonlyArray<{ readonly path: string; readonly valid: boolean }> | undefined;
    let submittedApi: ReturnType<typeof useWtEngine> | null = null;

    function StaticShell() {
      staticShellRenders += 1;
      return (
        <div>
          <WtField path="name" label="Name" />
          <WtField path="upper" label="Upper" type="computed" />
          <button type="submit">Save</button>
        </div>
      );
    }

    const { container, unmount } = render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            name: {
              type: 'text',
              value: 'Ada',
              validations: [{ rule: 'required', message: 'Name is required' }],
              ui: { label: 'Name' },
            },
            upper: { type: 'computed', rule: 'UPPER(name)', ui: { label: 'Upper' } },
          },
        }}
        onValidSubmit={(api) => {
          submittedApi = api;
          submittedName = api.snapshot['name'];
          submittedChangeSetName = api.changeSet?.changes['name'];
          submittedValidations = api.validations;
        }}
      >
        <StaticShell />
      </WtForm>,
    );

    expect(staticShellRenders).toBe(1);
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Grace' } });
    expect(screen.getByText('GRACE')).toBeTruthy();
    expect(staticShellRenders).toBe(1);

    const form = container.querySelector('form');
    if (!form) throw new Error('Missing form element');
    fireEvent.submit(form);
    await waitFor(() => expect(submittedName).toEqual({ kind: 'value', value: 'Grace' }));
    expect(submittedChangeSetName).toBe('Grace');
    expect(submittedValidations).toEqual([expect.objectContaining({ path: 'name', valid: true })]);

    if (!submittedApi) throw new Error('Expected submitted API reference');
    const capturedApi: ReturnType<typeof useWtEngine> = submittedApi;
    capturedApi.compile({
      name: { value: 'Fresh', validations: [{ rule: 'required', message: 'Required' }] },
    });
    expect(capturedApi.changeSet).toBeNull();
    expect(capturedApi.validations).toEqual([expect.objectContaining({ path: 'name', valid: true })]);
    unmount();

    // Render-prop children continue subscribing to whole-store updates cleanly
    let renderPropInvocations = 0;
    render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            name: { type: 'text', value: 'Ada', ui: { label: 'Name' } },
            upper: { type: 'computed', rule: 'UPPER(name)', ui: { label: 'Upper' } },
          },
        }}
        onValidSubmit={() => {}}
      >
        {(api) => {
          renderPropInvocations += 1;
          return (
            <div>
              <WtField path="name" label="RP Name" />
              <span data-testid="rp-upper">{String(api.getValue('upper'))}</span>
            </div>
          );
        }}
      </WtForm>,
    );

    const initialInvocations = renderPropInvocations;
    expect(screen.getByTestId('rp-upper').textContent).toBe('ADA');
    fireEvent.change(screen.getByLabelText('RP Name'), { target: { value: 'hopper' } });
    expect(screen.getByTestId('rp-upper').textContent).toBe('HOPPER');
    expect(renderPropInvocations).toBeGreaterThan(initialInvocations);
  });

  it('routes submission to onInvalidSubmit when a visible field has a computation error', async () => {
    const onValidSubmit = vi.fn();
    const onInvalidSubmit = vi.fn();

    const { container } = render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            divisor: { type: 'number', value: 0, ui: { label: 'Divisor' } },
            ratio: { type: 'computed', rule: '10 / divisor', ui: { label: 'Ratio' } },
          },
        }}
        onValidSubmit={onValidSubmit}
        onInvalidSubmit={onInvalidSubmit}
      >
        <WtField path="divisor" />
        <WtField path="ratio" />
        <button type="submit">Submit</button>
      </WtForm>,
    );

    const form = container.querySelector('form');
    if (!form) throw new Error('Missing form element');
    fireEvent.submit(form);

    await waitFor(() => expect(onInvalidSubmit).toHaveBeenCalledTimes(1));
    expect(onValidSubmit).not.toHaveBeenCalled();
    const summary = onInvalidSubmit.mock.calls[0]?.[1];
    expect(summary?.valid).toBe(true);
    expect(summary?.ready).toBe(false);
    expect(summary?.evaluationErrors['ratio']?.code).toBe(ErrorCode.EvalDivisionByZero);
  });

  it('scopes generated field DOM IDs uniquely across multiple WtForm instances while honoring explicit id overrides', () => {
    const schema = {
      version: '1.0',
      fields: {
        email: { type: 'text' as const, value: 'a@example.com', ui: { label: 'Email' } },
        note: { type: 'text' as const, value: 'hello', ui: { label: 'Note' } },
      },
    };

    const { container } = render(
      <div>
        <WtForm schema={schema} onValidSubmit={() => {}}>
          <WtField path="email" />
          <WtField path="note" id="explicit-note-id" />
        </WtForm>
        <WtForm schema={schema} onValidSubmit={() => {}}>
          <WtField path="email" />
        </WtForm>
      </div>,
    );

    const inputs = Array.from(container.querySelectorAll('input'));
    expect(inputs).toHaveLength(3);
    const firstEmail = inputs[0];
    const explicitNote = inputs[1];
    const secondEmail = inputs[2];
    if (!firstEmail || !explicitNote || !secondEmail) {
      throw new Error('Expected three rendered inputs');
    }

    expect(firstEmail.id).toMatch(/wt-field-email$/);
    expect(secondEmail.id).toMatch(/wt-field-email$/);
    expect(firstEmail.id).not.toBe(secondEmail.id);
    expect(explicitNote.id).toBe('explicit-note-id');

    const labels = Array.from(container.querySelectorAll('label'));
    expect(labels[0]?.htmlFor).toBe(firstEmail.id);
    expect(labels[1]?.htmlFor).toBe('explicit-note-id');
    expect(labels[2]?.htmlFor).toBe(secondEmail.id);
  });

  it('keeps hook order and generated input.id stable across conditional visibility transitions', () => {
    const schema = {
      version: '1.0',
      fields: {
        subtotal: { type: 'number' as const, value: 500, ui: { label: 'Subtotal' } },
        discountRate: {
          type: 'number' as const,
          value: 0.1,
          visibility: {
            rule: 'subtotal > 1000',
            onHide: HiddenValueBehavior.Preserve,
          },
          ui: { label: 'Discount Rate' },
        },
      },
    };

    render(
      <WtForm schema={schema} onValidSubmit={() => {}}>
        <WtField path="subtotal" />
        <WtField path="discountRate" />
      </WtForm>,
    );

    // Initially false
    expect(screen.queryByLabelText('Discount Rate')).toBeNull();

    // false -> true
    fireEvent.change(screen.getByLabelText('Subtotal'), { target: { value: '1500' } });
    const firstVisibleInput = screen.getByLabelText('Discount Rate') as HTMLInputElement;
    const stableId = firstVisibleInput.id;
    expect(stableId).toMatch(/wt-field-discountRate$/);

    // true -> false
    fireEvent.change(screen.getByLabelText('Subtotal'), { target: { value: '500' } });
    expect(screen.queryByLabelText('Discount Rate')).toBeNull();

    // false -> true again: hook order stays intact and id remains identical
    fireEvent.change(screen.getByLabelText('Subtotal'), { target: { value: '1500' } });
    const secondVisibleInput = screen.getByLabelText('Discount Rate') as HTMLInputElement;
    expect(secondVisibleInput.id).toBe(stableId);
  });

  it('caches committed validations read through useWtFormContext().engine across batches', () => {
    const schema = {
      version: '1',
      fields: {
        flag: { type: 'checkbox' as const, value: true },
        note: {
          type: 'text' as const,
          value: 'ok',
          validations: [{ rule: 'flag', message: 'Flag required' }],
        },
      },
    };
    let captured: ReturnType<typeof useWtFormContext> | null = null;
    function Reader() {
      captured = useWtFormContext();
      return null;
    }
    const { unmount } = render(
      <WtForm schema={schema} onValidSubmit={() => {}}>
        <Reader />
      </WtForm>,
    );
    const uncachedCtx = captured as ReturnType<typeof useWtFormContext>;
    if (!uncachedCtx) throw new Error('Expected form context');
    uncachedCtx.engine.engine.batch((send) => {
      send({ type: CommandType.SetValue, path: 'flag', payload: false });
      expect(() => uncachedCtx.engine.validations).toThrow(
        expect.objectContaining({ code: ErrorCode.TransactionAlreadyActive }),
      );
    });
    unmount();

    captured = null;
    render(
      <WtForm schema={schema} onValidSubmit={() => {}}>
        <Reader />
      </WtForm>,
    );
    const cachedCtx = captured as ReturnType<typeof useWtFormContext>;
    if (!cachedCtx) throw new Error('Expected form context');
    const before = cachedCtx.engine.validations;
    expect(before.find((r) => r.path === 'note')?.valid).toBe(true);
    expect(() =>
      cachedCtx.engine.engine.batch((send) => {
        send({ type: CommandType.SetValue, path: 'flag', payload: false });
        expect(cachedCtx.engine.validations).toBe(before);
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(cachedCtx.engine.validations.find((r) => r.path === 'note')?.valid).toBe(true);
  });

  it('keeps retained snapshot/visibility caches accurate and refreshes impure validations outside transactions', async () => {
    let externalOk = true;
    const schema = {
      version: '1',
      fields: {
        flag: { type: 'checkbox' as const, value: true },
        note: {
          type: 'text' as const,
          value: 'ok',
          visibility: { rule: 'flag', onHide: HiddenValueBehavior.Preserve },
          validations: [{ rule: 'extCheck', message: 'External failed' }],
        },
      },
    };
    let latest: ReturnType<typeof useWtEngine> | null = null;
    function Harness() {
      latest = useWtEngine(schema, {
        validators: {
          extCheck: (_v, ctx) => {
            void ctx.engine;
            return externalOk;
          },
        },
      });
      return null;
    }
    const { rerender } = render(<Harness />);
    if (!latest) throw new Error('Expected engine hook result');
    const retained: ReturnType<typeof useWtEngine> = latest;
    expect(retained.validations.find((r) => r.path === 'note')?.valid).toBe(true);
    externalOk = false;
    expect(retained.validations.find((r) => r.path === 'note')?.valid).toBe(false);

    // Reading retained getter after mutation must not poison version 1 cache slot
    retained.setValue('flag', false);
    expect(retained.visibility.note).toBe(false);
    rerender(<Harness />);
    retained.setValue('flag', true);
    expect(retained.visibility.note).toBe(true);
  });
});
