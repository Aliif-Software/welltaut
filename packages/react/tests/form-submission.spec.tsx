import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  AsyncValidationService,
  CommandType,
  HiddenValueBehavior,
  InvalidNumericDraftMessage,
  ValidationRuleName,
  WtValidation,
  type AuthoringSchema,
} from '@welltaut/core';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// @vitest-environment jsdom
import { WtField, WtForm, useWtFormContext } from '../src/ui';
import { type UseWtEngineResult } from '../src/use-wt-engine';
import { useWtHistory } from '../src/use-wt-history';
import { flushMicrotasks } from './helpers/flush-microtasks';

afterEach(cleanup);

describe('form submission', () => {
  it('submits current visibility after a silent field declaration and undo with no mounted fields', async () => {
    const submitted: Readonly<Record<string, boolean>>[] = [];
    const ref: { current?: UseWtEngineResult } = {};
    function Controls() {
      const form = useWtFormContext();
      const history = useWtHistory();
      const [show, setShow] = useState(true);
      if (!form) throw new Error('Expected a form');
      ref.current = form.engine;
      return (
        <>
          {show && <WtField path="amount" />}
          <button type="button" onClick={() => setShow(false)}>
            Hide
          </button>
          <button type="button" onClick={history.undo}>
            Undo
          </button>
          <button type="submit">Submit</button>
        </>
      );
    }
    render(
      <WtForm
        schema={{ amount: { value: 1 } }}
        onValidSubmit={(api) => {
          submitted.push(api.visibility);
        }}
      >
        <Controls />
      </WtForm>,
    );
    fireEvent.click(screen.getByText('Hide'));
    const api = ref.current;
    if (!api) throw new Error('Missing engine');
    const changes = vi.fn();
    const stop = api.engine.subscribe(changes);
    expect(api.visibility).toEqual({ amount: true });
    act(() => {
      api.dispatch({ type: CommandType.PatchMetadata, path: 'note', payload: {} });
    });
    stop();
    expect(changes).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Submit'));
    await flushMicrotasks();
    fireEvent.click(screen.getByText('Undo'));
    fireEvent.click(screen.getByText('Submit'));
    await flushMicrotasks();
    expect(submitted).toEqual([{ amount: true, note: true }, { amount: true }]);
  });

  it('submits current snapshots and visibility after undo and redo with all fields unmounted', async () => {
    const schema = {
      amount: { value: 1 },
      total: { rule: 'amount * 2' },
      extra: {
        value: 'note',
        visibility: { rule: 'amount > 2', onHide: HiddenValueBehavior.Preserve },
      },
    };
    const submitted: unknown[] = [];
    function Controls() {
      const form = useWtFormContext();
      const history = useWtHistory();
      const [show, setShow] = useState(true);
      return (
        <>
          {show && <WtField path="amount" />}
          <button type="button" onClick={() => form?.engine.setValue('amount', 5)}>
            Edit
          </button>
          <button type="button" onClick={() => setShow(false)}>
            Hide
          </button>
          <button type="button" onClick={history.undo}>
            Undo
          </button>
          <button type="button" onClick={history.redo}>
            Redo
          </button>
          <button type="submit">Submit</button>
        </>
      );
    }
    render(
      <WtForm
        schema={schema}
        onValidSubmit={(api) => {
          submitted.push([api.snapshot.total, api.visibility.extra, api.getValue('total')]);
        }}
      >
        <Controls />
      </WtForm>,
    );
    const click = (name: string) => fireEvent.click(screen.getByText(name));
    click('Edit');
    click('Submit');
    await flushMicrotasks();
    click('Hide');
    click('Undo');
    click('Submit');
    await flushMicrotasks();
    click('Redo');
    click('Submit');
    await flushMicrotasks();
    expect(submitted).toEqual([
      [{ kind: 'value', value: 10 }, true, 10],
      [{ kind: 'value', value: 2 }, false, 2],
      [{ kind: 'value', value: 10 }, true, 10],
    ]);
  });

  it('guards WtForm async submit callbacks against unmount and resets submitted on recompile', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        email: {
          type: 'text',
          value: 'ada@example.com',
          ui: { label: 'Email' },
          validations: [{ rule: ValidationRuleName.Required, message: 'Email required' }],
        },
      },
    };
    let resolveAsync: ((valid: boolean) => void) | undefined;
    const onValidSubmit = vi.fn();
    const capturedWt: { current: UseWtEngineResult | null } = { current: null };

    const { unmount } = render(
      <WtForm schema={schema} onValidSubmit={onValidSubmit}>
        {(wt) => {
          capturedWt.current = wt;
          return (
            <div>
              <WtField path="email" showErrorsOnTouchOnly />
              <button type="submit">Send</button>
            </div>
          );
        }}
      </WtForm>,
    );

    expect(capturedWt.current).not.toBeNull();
    const activeWt = capturedWt.current;
    if (!activeWt) return;
    const asyncService = new AsyncValidationService(activeWt.validation, {
      debounceMs: 0,
    });
    asyncService.registerAsyncValidator(
      'email',
      ({ path }) =>
        new Promise((resolve) => {
          resolveAsync = (valid) => resolve(valid ? { path, valid } : { path, valid, message: 'Taken' });
        }),
    );

    // Trigger pending async validation then submit, and unmount before it settles
    act(() => {
      activeWt.setValue('email', 'grace@example.com');
    });
    void asyncService.validateAsync('email', 'grace@example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    unmount();
    await act(async () => {
      resolveAsync?.(true);
      await Promise.resolve();
    });
    expect(onValidSubmit).not.toHaveBeenCalled();

    // Verify submitted flag resets on recompile (touch-gated error hides again)
    const emptySchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        title: {
          type: 'text',
          value: '',
          ui: { label: 'Title' },
          validations: [{ rule: ValidationRuleName.Required, message: 'Title required' }],
        },
      },
    };
    const secondWt: { current: UseWtEngineResult | null } = { current: null };
    render(
      <WtForm schema={emptySchema} onValidSubmit={() => {}}>
        {(wt) => {
          secondWt.current = wt;
          return (
            <div>
              <WtField path="title" showErrorsOnTouchOnly />
              <button type="submit">Submit</button>
            </div>
          );
        }}
      </WtForm>,
    );

    expect(screen.queryByText('Title required')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => {
      expect(screen.getByText('Title required')).toBeTruthy();
    });

    act(() => {
      secondWt.current?.compile({
        version: '2.0',
        fields: {
          title: {
            type: 'text',
            value: '',
            ui: { label: 'Title' },
            validations: [{ rule: ValidationRuleName.Required, message: 'Title required' }],
          },
        },
      });
    });
    expect(screen.queryByText('Title required')).toBeNull();
  });

  it.each([false, true])('rejects a draft entered during submit (pending validator: %s)', async (pending) => {
    const schema: AuthoringSchema = {
      version: '1',
      fields: { amount: { type: 'number', value: 10 } },
    };
    const onValidSubmit = vi.fn();
    const onInvalidSubmit = vi.fn();
    const captured: { current?: WtValidation } = {};
    render(
      <WtForm schema={schema} onValidSubmit={onValidSubmit} onInvalidSubmit={onInvalidSubmit}>
        {({ validation }) => {
          captured.current = validation;
          return <button type="submit">Submit invoice</button>;
        }}
      </WtForm>,
    );

    const validation = captured.current;
    if (!validation) throw new Error('Expected the validation runtime');
    let finishCheck = () => {};
    const check = new Promise<readonly []>((resolve) => {
      finishCheck = () => resolve([]);
    });
    if (pending) {
      validation.setAsyncValidationSource({
        waitForPending: () => check,
        getResolvedResults: () => [],
      });
    }
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Submit invoice' }));
      validation.setDraft('amount', { text: '1e-', message: InvalidNumericDraftMessage });
      expect(onValidSubmit).not.toHaveBeenCalled();
      expect(onInvalidSubmit).not.toHaveBeenCalled();
      finishCheck();
    });

    expect(onValidSubmit).not.toHaveBeenCalled();
    expect(onInvalidSubmit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        ready: false,
        errorsByPath: { amount: [InvalidNumericDraftMessage] },
      }),
    );
  });

  it('releases the submit lock on recompile and ignores the stale submit completion', async () => {
    const schemaV1: AuthoringSchema = { version: '1', fields: { name: { type: 'text', value: 'Ada' } } };
    const schemaV2: AuthoringSchema = { version: '2', fields: { name: { type: 'text', value: 'Grace' } } };
    const onValidSubmit = vi.fn();
    let finishFirst = () => {};
    let finishSecond = () => {};
    const first = new Promise<readonly []>((resolve) => {
      finishFirst = () => resolve([]);
    });
    const second = new Promise<readonly []>((resolve) => {
      finishSecond = () => resolve([]);
    });
    let call = 0;
    const captured: { wt: UseWtEngineResult | null } = { wt: null };
    render(
      <WtForm schema={schemaV1} onValidSubmit={onValidSubmit}>
        {(wt) => {
          captured.wt = wt;
          return <button type="submit">Submit invoice</button>;
        }}
      </WtForm>,
    );
    captured.wt?.validation.setAsyncValidationSource({
      waitForPending: () => (++call === 1 ? first : second),
      getResolvedResults: () => [],
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Submit invoice' }));
    });
    await act(async () => {
      captured.wt?.compile(schemaV2);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Submit invoice' }));
      fireEvent.click(screen.getByRole('button', { name: 'Submit invoice' }));
      finishFirst();
      await first;
      await flushMicrotasks();
    });
    expect(onValidSubmit).not.toHaveBeenCalled();

    await act(async () => {
      finishSecond();
      await second;
      await flushMicrotasks();
    });
    expect(onValidSubmit).toHaveBeenCalledOnce();
    expect(onValidSubmit.mock.calls[0]?.[0].getValue('name')).toBe('Grace');
  });
});
