// @vitest-environment jsdom
import { JsonForms as ReactForm } from '@jsonforms/react';
import { vanillaRenderers as renderers, vanillaCells } from '@jsonforms/vanilla-renderers';
import { JsonForms as VueForm, type JsonFormsChangeEvent } from '@jsonforms/vue';
import { vanillaRenderers as vueRenderers } from '@jsonforms/vue-vanilla';
import { fireEvent } from '@testing-library/dom';
import { act, render } from '@testing-library/react';
import { mount } from '@vue/test-utils';
import { StrictMode, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, shallowRef } from 'vue';

import { rejects } from './fixtures';
import { createQuote, quoteSchema, ui, type Quote } from './forms';

type Controller = ReturnType<typeof createQuote>;
const shared = { schema: quoteSchema, uischema: ui };

function react(controller: Controller) {
  let events = 0;
  let publish: (data: Quote) => void;
  function Form() {
    const [data, setData] = useState(controller.project);
    publish = setData;
    return (
      <ReactForm
        {...shared}
        data={data}
        middleware={controller.middleware}
        renderers={renderers}
        cells={vanillaCells}
        onChange={(event) => {
          events++;
          setData(event.data);
        }}
      />
    );
  }
  const view = render(
    <StrictMode>
      <Form />
    </StrictMode>,
  );
  return {
    root: view.container,
    events: () => events,
    publish: (data: Quote) => publish(data),
    async run(action: () => void) {
      act(action);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40);
      });
    },
    destroy: () => view.unmount(),
  };
}

function vue(controller: Controller) {
  let events = 0;
  const data = shallowRef(controller.project());
  const view = mount(
    defineComponent({
      setup: () => () =>
        h(VueForm, {
          ...shared,
          data: data.value,
          middleware: controller.middleware,
          renderers: vueRenderers,
          onChange: (event: JsonFormsChangeEvent) => {
            events++;
            data.value = event.data;
          },
        }),
    }),
    { attachTo: document.body },
  );
  return {
    root: view.element,
    events: () => events,
    publish: (value: Quote) => {
      data.value = value;
    },
    async run(action: () => void) {
      action();
      await nextTick();
      await vi.advanceTimersByTimeAsync(40);
      await nextTick();
    },
    destroy: () => view.unmount(),
  };
}

describe('pinned JSON Forms 3.9.0 vanilla controls with only the headless compiler and Core', () => {
  it('requires deliberate closure before accepting a renderer schema', () => {
    const { properties, type, required } = quoteSchema;
    rejects({ properties, type, required }, 'openObject', 'additionalProperties', '');
  });
  for (const [name, mountForm] of [
    ['React', react],
    ['Vue', vue],
  ] as const) {
    it(
      name + ' edits exact nested values, moves equal rows and maps issues by visible position',
      async () => {
        vi.useFakeTimers();
        const controller = createQuote();
        let view: ReturnType<typeof mountForm> | undefined;
        try {
          const form = mountForm(controller);
          const root: Element = form.root;
          view = form;
          const idle = () => form.run(() => {});
          const field = (key: string, i = 0) => {
            const input = root.querySelectorAll<HTMLInputElement>(
              'input[id^="#/properties/' + key + '"]',
            )[i];
            if (!input) throw new Error('Missing ' + key + ' ' + i);
            return input;
          };
          const edit = (value: string, i = 0) =>
            form.run(() => {
              fireEvent.change(field('price', i), { target: { value } });
            });
          const move = () =>
            form.run(() => {
              const selector =
                name === 'React' ? 'button.button-down' : 'button.array-list-item-move-down';
              const button = Array.from(root.querySelectorAll<HTMLButtonElement>(selector)).find(
                (b) => !b.disabled,
              );
              if (!button) throw new Error('Missing move control');
              fireEvent.click(button);
            });
          await idle();
          expect(field('price').type).toBe('text');
          expect(field('total').value).toBe('5');
          expect(field('total').disabled).toBe(true);
          const keys = controller.rows().map((row) => row.key);
          await move();
          expect(controller.rows().map((row) => row.key)).toEqual([...keys].reverse());
          expect(controller.commits).toBe(1);
          expect(field('total').value).toBe('5');

          const exact = '9007199254740993.125';
          await edit(exact);
          expect(controller.engine.getBlackboard().get(controller.pricePath(0))).toMatchObject({
            value: exact,
          });
          expect(field('line').value).toBe('18014398509481986.25');
          expect(field('subtotal').value).toBe('18014398509481988.75');
          expect(field('total').value).toBe('18014398509481988.75');
          const committed = controller.project();
          const server = createQuote(committed);
          try {
            expect(server.project()).toEqual(committed);
          } finally {
            server.engine.destroy();
          }

          await edit('01.00');
          expect(controller.project()).toEqual(committed);
          expect(controller.errors).toMatchObject([
            {
              instancePath: '/sections/0/items/0/price',
              schemaPath:
                '#/properties/sections/items/properties/items/items/properties/price/x-welltaut/precision',
              params: { code: 'precision' },
            },
          ]);
          expect(field('price').closest('.control')?.textContent).toContain('numeric profile');
          await move();
          expect(controller.errors[0]?.instancePath).toBe('/sections/0/items/1/price');
          expect(field('price', 1).value).toBe('01.00');
          expect(field('price', 1).closest('.control')?.textContent).toContain('numeric profile');
          expect(controller.rows().map((row) => row.key)).toEqual(keys);
          await edit('0.5', 1);
          expect(controller.errors).toEqual([]);
          expect(field('total').value).toBe('3.5');

          controller.setPrice(0, '5.5');
          const commits = controller.commits;
          await form.run(() => form.publish(controller.project()));
          expect(field('price').value).toBe('5.5');
          expect(field('total').value).toBe('12');
          await form.run(() => form.publish(structuredClone(controller.project())));
          const events = form.events();
          expect(events).toBeGreaterThan(0);
          await idle();
          expect(form.events()).toBe(events);
          expect(controller.commits).toBe(commits);
          expect(controller.rows().map((row) => row.key)).toEqual(keys);
        } finally {
          view?.destroy();
          controller.engine.destroy();
          vi.useRealTimers();
        }
      },
    );
  }
});
