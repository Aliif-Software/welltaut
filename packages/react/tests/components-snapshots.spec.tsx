// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  CommandOrigin,
  CommandType,
  WtEngine,
  WtValidation,
  HiddenValueBehavior,
  type AuthoringSchema,
} from '@welltaut/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WtCollection, WtField, WtForm } from '../src/ui';
import { useWtEngine } from '../src/use-wt-engine';
import { useWtField } from '../src/use-wt-field';

afterEach(cleanup);

describe('WtForm lazy getters and static-children subscription isolation', () => {
  it('keeps prior uiSchema and resolveUiField intact when compile() fails', () => {
    let capturedApi: ReturnType<typeof useWtEngine> | null = null;

    render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            customerName: { type: 'text', value: 'Ada', ui: { label: 'Customer Name' } },
          },
        }}
        onValidSubmit={() => {}}
      >
        {(wt) => {
          capturedApi = wt;
          return null;
        }}
      </WtForm>,
    );

    if (!capturedApi) throw new Error('Expected captured API');
    const api: ReturnType<typeof useWtEngine> = capturedApi;
    const originalUiSchema = api.uiSchema;
    expect(originalUiSchema).toBeDefined();
    expect(api.resolveUiField('customerName')?.ui?.label).toBe('Customer Name');

    expect(() =>
      api.compile({
        version: '2.0',
        fields: {
          broken: { type: 'computed', rule: '1 +', ui: { label: 'Broken' } },
        },
      }),
    ).toThrow();

    expect(api.uiSchema).toBe(originalUiSchema);
    expect(api.resolveUiField('customerName')?.ui?.label).toBe('Customer Name');
    expect(api.resolveUiField('broken')).toBeUndefined();
  });

  it('deeply freezes cached uiSchema without freezing caller input and rejects prototype keys', () => {
    let capturedApi: ReturnType<typeof useWtEngine> | null = null;
    const options = [{ label: 'Standard', value: 'std' }];
    const callerSchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        tier: {
          type: 'select',
          value: 'std',
          ui: { label: 'Tier', options },
        },
      },
    };

    render(
      <WtForm schema={callerSchema} onValidSubmit={() => {}}>
        {(wt) => {
          capturedApi = wt;
          return null;
        }}
      </WtForm>,
    );

    if (!capturedApi) throw new Error('Expected captured API');
    const api: ReturnType<typeof useWtEngine> = capturedApi;
    const tierUi = api.resolveUiField('tier');

    expect(Object.isFrozen(api.uiSchema)).toBe(true);
    expect(Object.isFrozen(api.uiSchema?.fields)).toBe(true);
    expect(Object.isFrozen(tierUi?.ui)).toBe(true);
    expect(Object.isFrozen(tierUi?.ui?.options)).toBe(true);
    expect(Object.isFrozen(tierUi?.ui?.options?.[0])).toBe(true);

    expect(Object.isFrozen(callerSchema)).toBe(false);
    expect(Object.isFrozen(options)).toBe(false);
    expect(Object.isFrozen(options[0])).toBe(false);

    expect(api.resolveUiField('toString')).toBeUndefined();
    expect(api.resolveUiField('__proto__')).toBeUndefined();
  });

  it('subscribes custom field renderers inside WtForm to reactive engine updates', () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        other: { type: 'text', value: 'initial', ui: { label: 'Other' } },
        custom: { type: 'text', value: 'x', ui: { label: 'Custom', component: 'watcher' } },
      },
    };

    render(
      <WtForm
        schema={schema}
        onValidSubmit={() => {}}
        renderers={{
          watcher: ({ engine }) => <div data-testid="watched-other">{String(engine.getValue('other') ?? '')}</div>,
        }}
      >
        <WtField path="other" />
        <WtField path="custom" />
      </WtForm>,
    );

    expect(screen.getByTestId('watched-other').textContent).toBe('initial');
    fireEvent.change(screen.getByLabelText('Other'), { target: { value: 'updated' } });
    expect(screen.getByTestId('watched-other').textContent).toBe('updated');
  });

  it('notifies only dirty field paths through the shared field subscription hub', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    try {
      const schema: Record<string, { value?: number; rule?: string }> = {
        f0: { value: 1 },
        f1: { rule: 'f0 * 2' },
      };
      for (let i = 2; i < 40; i += 1) {
        schema[`f${i}`] = { value: i };
      }
      engine.compile(schema);

      const sliceSpy = vi.spyOn(validation, 'getFieldSlice');
      function FieldProbe({ path }: { path: string }) {
        const field = useWtField(engine, path, validation);
        return <span data-testid={path}>{String(field.value ?? '')}</span>;
      }

      render(
        <div>
          {Object.keys(schema).map((path) => (
            <FieldProbe key={path} path={path} />
          ))}
        </div>,
      );

      sliceSpy.mockClear();
      act(() => {
        engine.dispatch({
          type: CommandType.SetValue,
          path: 'f0',
          payload: 21,
          origin: CommandOrigin.User,
        });
      });

      const checkedPaths = new Set(sliceSpy.mock.calls.map(([path]) => path));
      expect(checkedPaths.has('f0')).toBe(true);
      expect(checkedPaths.has('f1')).toBe(true);
      expect(checkedPaths.size).toBe(2);
      expect(screen.getByTestId('f1').textContent).toBe('42');
    } finally {
      validation.destroy();
      engine.destroy();
    }
  });

  it('preserves boolean option values in <WtField type="select" />', () => {
    let capturedApi: ReturnType<typeof useWtEngine> | null = null;
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        expedited: {
          type: 'select',
          value: false,
          ui: {
            label: 'Expedited',
            options: [
              { label: 'No', value: false },
              { label: 'Yes', value: true },
            ],
          },
        },
      },
    };

    render(
      <WtForm schema={schema} onValidSubmit={() => {}}>
        {(wt) => {
          capturedApi = wt;
          return <WtField path="expedited" />;
        }}
      </WtForm>,
    );

    if (!capturedApi) throw new Error('Expected captured API');
    const api: ReturnType<typeof useWtEngine> = capturedApi;
    const select = screen.getByLabelText('Expedited') as HTMLSelectElement;
    expect(select.value).toBe('false');
    fireEvent.change(select, { target: { value: 'true' } });
    expect(api.getValue('expedited')).toBe(true);
    expect(typeof api.getValue('expedited')).toBe('boolean');

    fireEvent.change(select, { target: { value: 'false' } });
    expect(api.getValue('expedited')).toBe(false);
    expect(typeof api.getValue('expedited')).toBe('boolean');
  });

  it('publishes store snapshot changes from WtCollection.clear()', () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        items: {
          type: 'collection',
          collection: {
            itemSchema: {
              version: '1.0',
              fields: {
                label: { type: 'text', value: '' },
              },
            },
          },
        },
        count: { type: 'computed', rule: 'COUNT(items[*].label)' },
      },
    };

    render(
      <WtForm schema={schema} onValidSubmit={() => {}}>
        {(wt) => (
          <div>
            <span data-testid="count">{String(wt.getValue('count') ?? 0)}</span>
            <WtCollection path="items">
              {({ append, clear, rows }) => (
                <div>
                  <span data-testid="rows">{rows.length}</span>
                  <button type="button" onClick={() => append({ label: 'A' })}>
                    Add
                  </button>
                  <button type="button" onClick={() => clear()}>
                    Clear
                  </button>
                </div>
              )}
            </WtCollection>
          </div>
        )}
      </WtForm>,
    );

    fireEvent.click(screen.getByText('Add'));
    fireEvent.click(screen.getByText('Add'));
    expect(screen.getByTestId('count').textContent).toBe('2');
    expect(screen.getByTestId('rows').textContent).toBe('2');

    fireEvent.click(screen.getByText('Clear'));
    expect(screen.getByTestId('count').textContent).toBe('0');
    expect(screen.getByTestId('rows').textContent).toBe('0');
  });

  it('updates render-prop wt.visibility and wt.snapshot even when child field hooks subscribe first', () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        amount: { type: 'number', value: 100, ui: { label: 'Amount' } },
        bonus: {
          type: 'number',
          value: 0,
          visibility: { rule: 'amount > 500', onHide: HiddenValueBehavior.Preserve },
          ui: { label: 'Bonus' },
        },
      },
    };

    render(
      <WtForm schema={schema} onValidSubmit={() => {}}>
        {(wt) => (
          <div>
            <WtField path="amount" />
            <span data-testid="bonus-visible">{String(wt.visibility['bonus'])}</span>
            <span data-testid="snap-amount">
              {String((wt.snapshot['amount'] as { value?: unknown } | undefined)?.value ?? '')}
            </span>
          </div>
        )}
      </WtForm>,
    );

    expect(screen.getByTestId('bonus-visible').textContent).toBe('false');
    expect(screen.getByTestId('snap-amount').textContent).toBe('100');

    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '1000' } });
    expect(screen.getByTestId('bonus-visible').textContent).toBe('true');
    expect(screen.getByTestId('snap-amount').textContent).toBe('1000');
  });
});
