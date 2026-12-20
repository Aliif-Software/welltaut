import type { WtSchema } from '@welltaut/core';
import { HiddenValueBehavior } from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import { WtField, WtForm, useWtEngine, useWtField } from '../src';
import { findVNode, mountHook } from './helpers/hook-harness';

vi.mock('react', async () => (await import('./helpers/mock-react')).createReactMock());
describe('@welltaut/react hooks & UI components', () => {
  it('compiles initialSchema synchronously on the very first render before effects run', () => {
    const schema: WtSchema = {
      price: {
        value: 100,
        validations: [{ rule: 'value > 0', message: 'Price must be positive' }],
      },
      qty: { value: 2 },
      total: { rule: 'price * qty' },
      discountNote: {
        value: 'VIP',
        visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'total >= 200' },
      },
    };

    const harness = mountHook(() => useWtEngine(schema));

    // Verified on initial render pass BEFORE useEffect executes
    expect(harness.firstRenderResult.compiled).toBe(true);
    expect(harness.firstRenderResult.getValue('total')).toBe(200);
    expect(harness.firstRenderResult.snapshot['total']).toMatchObject({
      kind: 'value',
      value: 200,
    });
    expect(harness.firstRenderResult.visibility['discountNote']).toBe(true);
    expect(harness.firstRenderResult.validations.length).toBeGreaterThan(0);

    harness.unmount();
  });

  it('survives React 18/19 StrictMode mount -> cleanup -> remount with state and subscriptions intact', () => {
    const schema: WtSchema = {
      price: { value: 50 },
      qty: { value: 2 },
      total: { rule: 'price * qty' },
    };

    const harness = mountHook(() => useWtEngine(schema));

    // Edit state before StrictMode remount cycle
    harness.result.setValue('price', 75);
    expect(harness.result.getValue('total')).toBe(150);

    // Simulate React StrictMode effect cleanup + effect re-run on same instance
    harness.strictModeRemount();

    expect(harness.result.compiled).toBe(true);
    expect(harness.result.getValue('price')).toBe(75);
    expect(harness.result.getValue('total')).toBe(150);

    // Mutations after StrictMode remount must still trigger reactive updates
    harness.result.setValue('qty', 4);
    expect(harness.result.getValue('total')).toBe(300);
    expect(harness.result.snapshot['total']).toMatchObject({ kind: 'value', value: 300 });

    harness.unmount();
  });

  it('does not recompile or overwrite user edits when re-rendered with a new inline schema object literal', () => {
    const harness = mountHook(({ inlineSchema }) => useWtEngine(inlineSchema), {
      inlineSchema: {
        price: { value: 10 },
        doubled: { rule: 'price * 2' },
      } as WtSchema,
    });

    expect(harness.result.getValue('price')).toBe(10);
    expect(harness.result.getValue('doubled')).toBe(20);

    // User modifies price
    harness.result.setValue('price', 25);
    expect(harness.result.getValue('price')).toBe(25);
    expect(harness.result.getValue('doubled')).toBe(50);

    // Re-render with a brand-new object reference for inline schema
    harness.rerender({
      inlineSchema: {
        price: { value: 10 },
        doubled: { rule: 'price * 2' },
      },
    });

    // User edits must be preserved
    expect(harness.result.getValue('price')).toBe(25);
    expect(harness.result.getValue('doubled')).toBe(50);

    harness.unmount();
  });

  it('useWtField reads value, updates via setValue, reflects visibility/error, and evaluates explain lazily (0 calls during render)', () => {
    const schema: WtSchema = {
      age: {
        value: 15,
        validations: [{ rule: 'value >= 18', message: 'Must be an adult' }],
      },
      voterId: {
        value: '',
        visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'age >= 18' },
      },
    };

    let explainSpy: ReturnType<typeof vi.spyOn> | null = null;

    const harness = mountHook(() => {
      const wt = useWtEngine(schema);
      if (!explainSpy) {
        explainSpy = vi.spyOn(wt.engine, 'explain');
      }
      const ageField = useWtField(wt, 'age');
      const voterField = useWtField(wt, 'voterId');
      const ageVNode = WtField({ engine: wt, path: 'age', type: 'number', label: 'Age' });
      return { wt, ageField, voterField, ageVNode };
    });

    // Initial render + WtField render must NOT call explain()
    expect(explainSpy).not.toBeNull();
    expect(explainSpy).toHaveBeenCalledTimes(0);

    expect(harness.result.ageField.value).toBe(15);
    expect(harness.result.ageField.error).toBe('Must be an adult');
    expect(harness.result.voterField.visible).toBe(false);

    // Update age via field.setValue
    harness.result.ageField.setValue(21);

    expect(harness.result.ageField.value).toBe(21);
    expect(harness.result.ageField.error).toBeUndefined();
    expect(harness.result.voterField.visible).toBe(true);

    // Still 0 calls to explain after state update and re-render!
    expect(explainSpy).toHaveBeenCalledTimes(0);

    // Accessing lazy getter field.explanation triggers explain exactly once
    const exp1 = harness.result.ageField.explanation;
    expect(exp1?.path).toBe('age');
    expect(exp1?.value).toBe(21);
    expect(explainSpy).toHaveBeenCalledTimes(1);

    // Calling field.getExplanation() triggers explain on demand
    const exp2 = harness.result.ageField.getExplanation();
    expect(exp2?.value).toBe(21);
    expect(explainSpy).toHaveBeenCalledTimes(2);

    harness.unmount();
  });

  it('WtField type="number" allows clearing input to empty string without snapping to 0, and parses numeric input', () => {
    const schema: WtSchema = {
      qty: { value: 5 },
    };

    const harness = mountHook(() => {
      const wt = useWtEngine(schema);
      const vnode = WtField({ engine: wt, path: 'qty', label: 'Quantity', type: 'number' });
      return { wt, vnode };
    });

    let input = findVNode(harness.result.vnode, (n) => n.type === 'input');
    expect(input).not.toBeNull();
    expect(input?.props.value).toBe('5');

    // Clear the input
    const onChange = input?.props.onChange as (e: { target: { value: string } }) => void;
    onChange({ target: { value: '' } });

    input = findVNode(harness.result.vnode, (n) => n.type === 'input');
    expect(input?.props.value).toBe('');
    expect(harness.result.wt.getValue('qty')).toBeNull();

    // Type '42'
    const onChangeAfterClear = input?.props.onChange as (e: { target: { value: string } }) => void;
    onChangeAfterClear({ target: { value: '42' } });

    input = findVNode(harness.result.vnode, (n) => n.type === 'input');
    expect(input?.props.value).toBe('42');
    expect(harness.result.wt.getValue('qty')).toBe(42);

    // External update syncs over draft
    harness.result.wt.setValue('qty', 99);
    input = findVNode(harness.result.vnode, (n) => n.type === 'input');
    expect(input?.props.value).toBe('99');

    harness.unmount();
  });

  it('WtField supports checkbox, select, textarea, computed, hidden fields, and a11y error attributes', () => {
    const schema: WtSchema = {
      agree: { value: false },
      basePrice: { value: 100 },
      multiplier: { value: 1 },
      notes: {
        value: '',
        validations: [{ rule: 'value != ""', message: 'Notes must be at least 5 chars' }],
      },
      summary: { rule: 'basePrice * multiplier' },
      secret: {
        value: 'hidden',
        visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'agree == true' },
      },
    };

    const harness = mountHook(() => {
      const wt = useWtEngine(schema);
      const checkboxNode = WtField({
        engine: wt,
        path: 'agree',
        type: 'checkbox',
        label: 'Agree',
      });
      const selectNode = WtField({
        engine: wt,
        path: 'multiplier',
        type: 'select',
        label: 'Multiplier',
        options: [
          { label: 'Standard (1x)', value: 1 },
          { label: 'Enterprise (3x)', value: 3 },
        ],
      });
      const textareaNode = WtField({
        engine: wt,
        path: 'notes',
        type: 'textarea',
        label: 'Notes',
        rows: 4,
      });
      const computedNode = WtField({
        engine: wt,
        path: 'summary',
        type: 'computed',
        label: 'Summary',
      });
      const secretNode = WtField({
        engine: wt,
        path: 'secret',
        type: 'text',
        label: 'Secret',
      });
      return {
        wt,
        checkboxNode,
        selectNode,
        textareaNode,
        computedNode,
        secretNode,
      };
    });

    // Hidden field returns null when visible === false
    expect(harness.result.secretNode).toBeNull();

    // Invalid textarea sets aria-invalid, aria-describedby, and renders error alert
    const textarea = findVNode(harness.result.textareaNode, (n) => n.type === 'textarea');
    expect(textarea).not.toBeNull();
    expect(textarea?.props['aria-invalid']).toBe(true);
    const describedBy = textarea?.props['aria-describedby'];
    expect(typeof describedBy).toBe('string');
    expect(describedBy).toMatch(/wt-field-notes-error$/);

    const alertNode = findVNode(harness.result.textareaNode, (n) => n.props.role === 'alert');
    expect(alertNode).not.toBeNull();
    expect(alertNode?.props.id).toBe(describedBy);
    expect(alertNode?.props.children).toBe('Notes must be at least 5 chars');

    // Update textarea to valid value
    const onTextareaChange = textarea?.props.onChange as (e: { target: { value: string } }) => void;
    onTextareaChange({ target: { value: 'hello world' } });

    const updatedTextarea = findVNode(harness.result.textareaNode, (n) => n.type === 'textarea');
    expect(updatedTextarea?.props['aria-invalid']).toBe(false);
    expect(updatedTextarea?.props['aria-describedby']).toBeUndefined();
    expect(findVNode(harness.result.textareaNode, (n) => n.props.role === 'alert')).toBeNull();

    // Update select
    const select = findVNode(harness.result.selectNode, (n) => n.type === 'select');
    expect(select).not.toBeNull();
    const onSelectChange = select?.props.onChange as (e: { target: { value: string } }) => void;
    onSelectChange({ target: { value: '3' } });
    expect(harness.result.wt.getValue('multiplier')).toBe(3);

    // Computed field reflects updated rule value in <output data-wt-computed="summary">
    const output = findVNode(harness.result.computedNode, (n) => n.type === 'output');
    expect(output).not.toBeNull();
    expect(output?.props['data-wt-computed']).toBe('summary');
    expect(output?.props.children).toBe('300');

    // Toggle checkbox -> reveals secret field
    const checkbox = findVNode(harness.result.checkboxNode, (n) => n.type === 'input');
    expect(checkbox?.props.checked).toBe(false);
    const onCheckboxChange = checkbox?.props.onChange as (e: { target: { checked: boolean } }) => void;
    onCheckboxChange({ target: { checked: true } });

    expect(harness.result.wt.getValue('agree')).toBe(true);
    expect(harness.result.secretNode).not.toBeNull();

    harness.unmount();
  });

  it('WtForm verifies validity before calling onValidSubmit', async () => {
    const schema: WtSchema = {
      name: { value: 'Ada' },
    };
    const onValidSubmit = vi.fn();

    const harness = mountHook(() =>
      WtForm({
        schema,
        onValidSubmit,
        className: 'wt-test-form',
        children: (api) => WtField({ engine: api, path: 'name', label: 'Name' }),
      }),
    );

    const formNode = findVNode(harness.result, (n) => n.type === 'form');
    expect(formNode).not.toBeNull();
    expect(formNode?.props.className).toBe('wt-test-form');

    const preventDefault = vi.fn();
    const handleSubmit = formNode?.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>;
    await handleSubmit({ preventDefault });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onValidSubmit).toHaveBeenCalledTimes(1);
    expect(onValidSubmit.mock.calls[0]?.[0]?.getValue('name')).toBe('Ada');

    harness.unmount();
  });
});
