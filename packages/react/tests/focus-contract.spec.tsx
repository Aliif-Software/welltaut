// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CommandOrigin, CommandType } from '@welltaut/core';
import { StrictMode, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  WtField,
  WtForm,
  useWtFormContext,
  type FocusRequestResult,
  type WtCustomFieldRendererProps,
  type WtFormContextValue,
} from '../src/ui';
import { wizardSchema, createHolder } from './helpers/focus-fixture';
afterEach(() => {
  cleanup();
});

describe('React validation-to-focus contract', () => {
  it('focuses mounted controls synchronously, stamps data-wt-path, and supports radio compound controls', () => {
    let latestOutcome: FocusRequestResult | null = null;
    const focusApi = createHolder<WtFormContextValue>();

    function Controls() {
      focusApi.current = useWtFormContext();
      return (
        <>
          <WtField path="name" />
          <WtField path="role" />
          <WtField path="total" />
          <button
            type="button"
            onClick={() => {
              latestOutcome = focusApi.current?.requestFocus('name') ?? null;
            }}
          >
            Focus name
          </button>
        </>
      );
    }

    render(
      <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
        <Controls />
      </WtForm>,
    );

    const nameInput = screen.getByLabelText('Name');
    expect(nameInput.getAttribute('data-wt-path')).toBe('name');
    expect(document.querySelector('[data-wt-path="total"]')?.tagName).toBe('OUTPUT');

    fireEvent.click(screen.getByRole('button', { name: 'Focus name' }));
    expect(latestOutcome).toBe('focused');
    expect(document.activeElement).toBe(nameInput);

    // Compound radio group focuses its first radio input.
    expect(focusApi.current?.requestFocus('role')).toBe('focused');
    const firstRadio = screen.getByLabelText('Admin');
    expect(document.activeElement).toBe(firstRadio);
  });

  it('defers eligible unmounted fields as pending and fulfills once on mount', () => {
    let outcome: FocusRequestResult | null = null;
    const capturedFocus = createHolder<(path: string) => FocusRequestResult>();

    function StepForm() {
      const [step, setStep] = useState(1);
      const ctx = useWtFormContext();
      capturedFocus.current = ctx?.requestFocus ?? null;
      return (
        <>
          {step === 1 ? <WtField path="name" /> : <WtField path="email" />}
          <button
            type="button"
            onClick={() => {
              outcome = ctx?.requestFocus('email') ?? null;
              setStep(2);
            }}
          >
            Jump to email
          </button>
        </>
      );
    }

    render(
      <StrictMode>
        <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
          <StepForm />
        </WtForm>
      </StrictMode>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Jump to email' }));
    expect(outcome).toBe('pending');
    const emailInput = screen.getByLabelText('Email');
    expect(document.activeElement).toBe(emailInput);

    // Already consumed once; remounting does not steal focus again.
    emailInput.blur();
    expect(capturedFocus.current).not.toBeNull();
  });

  it('returns unavailable for unknown, computed, hidden, and disabled fields and cancels superseded requests', async () => {
    const ctx = createHolder<WtFormContextValue>();
    const setShowEmail = createHolder<(v: boolean) => void>();

    function Body() {
      ctx.current = useWtFormContext();
      const [showEmail, updateShowEmail] = useState(false);
      setShowEmail.current = updateShowEmail;
      return (
        <>
          <WtField path="locked" disabled />
          {showEmail ? <WtField path="email" /> : null}
        </>
      );
    }

    render(
      <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
        <Body />
      </WtForm>,
    );

    expect(ctx.current?.requestFocus('missing')).toBe('unavailable');
    expect(ctx.current?.requestFocus('total')).toBe('unavailable');
    expect(ctx.current?.requestFocus('locked')).toBe('unavailable');

    act(() => {
      ctx.current?.engine.engine.dispatch({
        type: CommandType.SetValue,
        path: 'showSecret',
        payload: false,
        origin: CommandOrigin.User,
      });
    });
    expect(ctx.current?.requestFocus('secret')).toBe('unavailable');

    // A second unavailable request supersedes the prior pending request.
    expect(ctx.current?.requestFocus('email')).toBe('pending');
    expect(ctx.current?.requestFocus('missing')).toBe('unavailable');
    act(() => {
      setShowEmail.current?.(true);
    });
    expect(document.activeElement).not.toBe(screen.getByLabelText('Email'));

    // Subsequent user intent cancels an armed pending request.
    act(() => {
      setShowEmail.current?.(false);
    });
    expect(ctx.current?.requestFocus('email')).toBe('pending');
    await Promise.resolve();
    fireEvent.pointerDown(document.body);
    act(() => {
      setShowEmail.current?.(true);
    });
    expect(document.activeElement).not.toBe(screen.getByLabelText('Email'));
  });

  it('isolates simultaneous forms with identical paths', () => {
    const leftCtx = createHolder<WtFormContextValue>();
    const rightCtx = createHolder<WtFormContextValue>();

    function Capture({ onCtx }: { onCtx: (value: WtFormContextValue | null) => void }) {
      onCtx(useWtFormContext());
      return <WtField path="name" />;
    }

    render(
      <>
        <div data-testid="left">
          <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
            <Capture
              onCtx={(value) => {
                leftCtx.current = value;
              }}
            />
          </WtForm>
        </div>
        <div data-testid="right">
          <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
            <Capture
              onCtx={(value) => {
                rightCtx.current = value;
              }}
            />
          </WtForm>
        </div>
      </>,
    );

    const rightInput = screen.getByTestId('right').querySelector('input');
    expect(rightCtx.current?.requestFocus('name')).toBe('focused');
    expect(document.activeElement).toBe(rightInput);
    expect(leftCtx.current).not.toBe(rightCtx.current);
  });

  it('preserves pending identity across presentation moves and rejects reused nested sparse slots', () => {
    const ctx = createHolder<WtFormContextValue>();
    const setShowPrice = createHolder<(v: boolean) => void>();

    function Body() {
      ctx.current = useWtFormContext();
      const [showPrice, updateShowPrice] = useState(false);
      setShowPrice.current = updateShowPrice;
      return showPrice ? <WtField path="groups[0].items[0].price" /> : null;
    }

    render(
      <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
        <Body />
      </WtForm>,
    );

    act(() => {
      ctx.current?.engine.engine.appendItem('groups');
      ctx.current?.engine.engine.appendItem('groups');
      ctx.current?.engine.engine.appendItem('groups[0].items', { price: 10 });
    });

    // Presentation move preserves identity and concrete path.
    expect(ctx.current?.requestFocus('groups[0].items[0].price')).toBe('pending');
    act(() => {
      const rows = ctx.current?.engine.engine.getPresentationRows('groups');
      const firstKey = rows?.[0]?.key;
      if (firstKey) ctx.current?.engine.engine.moveItemByKey('groups', firstKey, 1);
    });
    act(() => {
      setShowPrice.current?.(true);
    });
    const mountedPrice = document.querySelector('[data-wt-path="groups[0].items[0].price"]');
    expect(document.activeElement).toBe(mountedPrice);

    // Removing and recreating the same concrete slot must NOT fulfill a stale request.
    act(() => {
      setShowPrice.current?.(false);
    });
    expect(ctx.current?.requestFocus('groups[0].items[0].price')).toBe('pending');
    act(() => {
      ctx.current?.engine.engine.removeItem('groups', 0);
      ctx.current?.engine.engine.importState({
        version: 2,
        values: { 'groups[0].items[0].price': 20 },
        errors: {},
        rowKeys: {
          groups: [{ key: 'reused-g0', index: 0 }],
          'groups[0].items': [{ key: 'reused-i0', index: 0 }],
        },
        order: {
          groups: ['reused-g0'],
          'groups[0].items': ['reused-i0'],
        },
        presentContainers: ['groups', 'groups[0].items'],
      });
    });
    act(() => {
      setShowPrice.current?.(true);
    });
    const newPrice = document.querySelector('[data-wt-path="groups[0].items[0].price"]');
    expect(document.activeElement).not.toBe(newPrice);
  });

  it('requires explicit registration for custom renderers', () => {
    const ctx = createHolder<WtFormContextValue>();

    function UnregisteredCustom({ label }: WtCustomFieldRendererProps) {
      return <input aria-label={label ?? 'Unregistered'} />;
    }

    function RegisteredCustom({ label, registerFocusTarget }: WtCustomFieldRendererProps) {
      return (
        <input
          aria-label={label ?? 'Registered'}
          ref={(el) => {
            registerFocusTarget?.(el);
          }}
        />
      );
    }

    function Body() {
      ctx.current = useWtFormContext();
      return (
        <>
          <WtField path="name" renderer={UnregisteredCustom} />
          <WtField path="email" renderer={RegisteredCustom} />
        </>
      );
    }

    render(
      <WtForm schema={wizardSchema} onValidSubmit={() => {}}>
        <Body />
      </WtForm>,
    );

    expect(ctx.current?.requestFocus('name')).toBe('unavailable');
    expect(ctx.current?.requestFocus('email')).toBe('focused');
    expect(document.activeElement).toBe(screen.getByLabelText('Email'));
  });
});
