// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ArityKind, EngineHistory, HiddenValueBehavior, type WtTextResolver } from '@welltaut/core';
import { memo, Profiler, useEffect, useMemo, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { WtCollection, WtField, WtForm, WtNode } from '../src/ui';
import { useWtEngine } from '../src/use-wt-engine';

afterEach(cleanup);

describe('WtCollection transactional row identity and atomic clear', () => {
  it('exposes rows, resolveFieldPath, removeByKey, and executes clear() as one atomic transaction', () => {
    let emissions = 0;
    const holder: { history: EngineHistory | null } = { history: null };

    function CollectionHarness() {
      const wt = useWtEngine({
        items: { collection: { itemSchema: { name: { value: '' } } } },
      });

      useEffect(() => {
        const history = new EngineHistory(wt.engine);
        history.attach();
        holder.history = history;
        const unsub = wt.engine.subscribe(() => {
          emissions += 1;
        });
        return () => {
          unsub();
          history.detach();
        };
      }, [wt.engine]);

      return (
        <WtCollection engine={wt} path="items">
          {({ rows, indices, resolveFieldPath, append, removeByKey, clear }) => (
            <div>
              <button
                type="button"
                onClick={() => {
                  append({ name: 'Alpha' });
                  append({ name: 'Beta' });
                  append({ name: 'Gamma' });
                }}
              >
                seed
              </button>
              <button
                type="button"
                onClick={() => {
                  const first = rows[0];
                  if (first) removeByKey(first.key);
                }}
              >
                remove-first
              </button>
              <button type="button" onClick={clear}>
                clear-all
              </button>
              <button type="button" onClick={() => holder.history?.undo()}>
                undo
              </button>
              <span data-testid="summary">
                {rows
                  .map(
                    (row) =>
                      `${row.key}@${row.index}:${resolveFieldPath(row.key, 'name')}=${String(
                        wt.getValue(resolveFieldPath(row.key, 'name')),
                      )}`,
                  )
                  .join('|')}
              </span>
              <span data-testid="indices">{indices.join(',')}</span>
            </div>
          )}
        </WtCollection>
      );
    }

    render(<CollectionHarness />);

    fireEvent.click(screen.getByText('seed'));
    expect(screen.getByTestId('indices').textContent).toBe('0,1,2');
    const initialSummary = screen.getByTestId('summary').textContent ?? '';
    expect(initialSummary).toContain('items[0].name=Alpha');
    expect(initialSummary).toContain('items[1].name=Beta');
    expect(initialSummary).toContain('items[2].name=Gamma');

    // Removing index 0 via removeByKey preserves sparse indices 1 and 2
    fireEvent.click(screen.getByText('remove-first'));
    expect(screen.getByTestId('indices').textContent).toBe('1,2');
    const afterRemove = screen.getByTestId('summary').textContent ?? '';
    expect(afterRemove).not.toContain('Alpha');
    expect(afterRemove).toContain('items[1].name=Beta');
    expect(afterRemove).toContain('items[2].name=Gamma');

    // Atomic clear() emits exactly one ChangeSet and creates one history checkpoint
    const historyDepth = holder.history?.depth().undo ?? 0;
    const emissionsBeforeClear = emissions;
    const undoDepthBeforeClear = historyDepth;
    fireEvent.click(screen.getByText('clear-all'));
    expect(screen.getByTestId('indices').textContent).toBe('');
    expect(emissions).toBe(emissionsBeforeClear + 1);
    expect(holder.history?.depth().undo).toBe(undoDepthBeforeClear + 1);

    // Single undo restores both rows with exact keys and values
    fireEvent.click(screen.getByText('undo'));
    expect(screen.getByTestId('summary').textContent).toBe(afterRemove);
  });
});

describe('WtForm O(1) stable WtEngineContext isolation', () => {
  it('triggers zero extra renders in sibling WtField when an unrelated field changes', () => {
    let probeBRenders = 0;
    let fieldBCommits = 0;

    const ProbeA = memo(function ProbeA() {
      return <WtField path="a" label="Field A" />;
    });

    const ProbeB = memo(function ProbeB() {
      probeBRenders += 1;
      return (
        <Profiler
          id="field-b"
          onRender={() => {
            fieldBCommits += 1;
          }}
        >
          <WtField path="b" label="Field B" />
        </Profiler>
      );
    });

    render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            a: { type: 'text', value: 'alpha', ui: { label: 'Field A' } },
            b: { type: 'text', value: 'beta', ui: { label: 'Field B' } },
          },
        }}
        onValidSubmit={() => {}}
      >
        <ProbeA />
        <ProbeB />
      </WtForm>,
    );

    expect(probeBRenders).toBe(1);
    expect(fieldBCommits).toBe(1);

    fireEvent.change(screen.getByLabelText('Field A'), { target: { value: 'alpha-updated' } });
    fireEvent.change(screen.getByLabelText('Field A'), { target: { value: 'alpha-again' } });

    expect((screen.getByLabelText('Field A') as HTMLInputElement).value).toBe('alpha-again');
    expect((screen.getByLabelText('Field B') as HTMLInputElement).value).toBe('beta');
    expect(probeBRenders).toBe(1);
    expect(fieldBCommits).toBe(1);
  });

  it('keeps WtNode visibility reactive through stable WtEngineContext', () => {
    render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            showSecret: { type: 'checkbox', value: false, ui: { label: 'Show Secret' } },
            secret: {
              type: 'text',
              value: 'hidden-value',
              ui: { label: 'Secret' },
              visibility: {
                rule: 'showSecret == true',
                onHide: HiddenValueBehavior.Preserve,
              },
            },
          },
        }}
        onValidSubmit={() => {}}
      >
        <WtNode path="showSecret" />
        <WtNode path="secret" />
      </WtForm>,
    );

    expect(screen.queryByLabelText('Secret')).toBeNull();
    fireEvent.click(screen.getByLabelText('Show Secret'));
    expect(screen.getByLabelText('Secret')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Show Secret'));
    expect(screen.queryByLabelText('Secret')).toBeNull();
  });

  it('evaluates custom domain functions passed via WtForm options on initial render and edits', () => {
    render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            wealth: { type: 'number', value: 1000, ui: { label: 'Wealth' } },
            due: { type: 'computed', rule: 'ZAKAT_DUE(wealth)', ui: { label: 'Due' } },
          },
        }}
        options={{
          functions: [
            {
              name: 'ZAKAT_DUE',
              arity: { kind: ArityKind.Exact, count: 1 },
              evaluate: ([val]) => Number(val) * 0.025,
            },
          ],
        }}
        onValidSubmit={() => {}}
      >
        <WtField path="wealth" />
        <WtField path="due" />
      </WtForm>,
    );

    expect(screen.getByText('25')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Wealth'), { target: { value: '2000' } });
    expect(screen.getByText('50')).toBeTruthy();
  });

  it('resolves localized labels, hints, errors, and option labels reactively via WtForm textResolver', () => {
    function LocalizedFormHarness() {
      const [locale, setLocale] = useState<'en' | 'ar'>('en');
      const textResolver = useMemo<WtTextResolver>(
        () => ({
          label(path, field) {
            if (locale === 'ar' && path === 'madhhab') return 'المذهب';
            if (locale === 'ar' && path === 'agreed') return 'موافق';
            return field.ui?.label;
          },
          hint(path, field) {
            if (locale === 'ar' && path === 'madhhab') return 'اختر المذهب';
            return field.ui?.hint;
          },
          error(messageOrCode) {
            if (locale === 'ar' && messageOrCode === 'err.required') return 'مطلوب';
            return messageOrCode;
          },
          option(value, fallback) {
            if (locale === 'ar' && value === 'hanafi') return 'حنفي';
            return fallback;
          },
        }),
        [locale],
      );

      return (
        <div>
          <button type="button" onClick={() => setLocale((l) => (l === 'en' ? 'ar' : 'en'))}>
            toggle-locale
          </button>
          <WtForm
            schema={{
              version: '1.0',
              fields: {
                madhhab: {
                  type: 'select',
                  value: '',
                  validations: [{ rule: 'required', message: 'err.required' }],
                  ui: {
                    label: 'School',
                    hint: 'Choose a school',
                    options: [
                      { label: 'Select...', value: '' },
                      { label: 'Hanafi', value: 'hanafi' },
                    ],
                  },
                },
                agreed: {
                  type: 'checkbox',
                  value: false,
                  ui: { label: 'Agreed', hint: 'Confirm terms' },
                },
              },
            }}
            textResolver={textResolver}
            onValidSubmit={() => {}}
          >
            <WtNode path="madhhab" />
            <WtField path="agreed" />
          </WtForm>
        </div>
      );
    }

    render(<LocalizedFormHarness />);

    expect(screen.getByLabelText(/School/)).toBeTruthy();
    expect(screen.getByText('Hanafi')).toBeTruthy();
    expect(screen.getByText('err.required')).toBeTruthy();
    expect(screen.getByLabelText('Agreed')).toBeTruthy();
    expect(screen.getByText('Confirm terms')).toBeTruthy();

    fireEvent.click(screen.getByText('toggle-locale'));

    expect(screen.getByLabelText(/المذهب/)).toBeTruthy();
    expect(screen.getByText('حنفي')).toBeTruthy();
    expect(screen.getByText('مطلوب')).toBeTruthy();
    expect(screen.getByLabelText('موافق')).toBeTruthy();

    // Selecting a valid value hides error and reveals the localized hint
    fireEvent.change(screen.getByLabelText(/المذهب/), { target: { value: 'string:hanafi' } });
    expect(screen.queryByText('مطلوب')).toBeNull();
    expect(screen.getByText('اختر المذهب')).toBeTruthy();
  });
});
