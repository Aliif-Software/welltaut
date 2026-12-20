// @vitest-environment jsdom
import { HiddenValueBehavior, type AuthoringSchema } from '@welltaut/core';

export const wizardSchema: AuthoringSchema = {
  version: '1.0',
  fields: {
    showSecret: { type: 'checkbox', value: true },
    name: { type: 'text', value: 'Ada', ui: { label: 'Name' } },
    secret: {
      type: 'text',
      value: 'hidden-or-shown',
      visibility: { rule: 'showSecret == true', onHide: HiddenValueBehavior.Preserve },
      ui: { label: 'Secret' },
    },
    locked: { type: 'text', value: 'fixed', ui: { label: 'Locked' } },
    total: { type: 'computed', rule: '1 + 2', ui: { label: 'Total' } },
    email: { type: 'email', value: 'ada@example.com', ui: { label: 'Email' } },
    role: {
      type: 'radio',
      value: 'admin',
      ui: {
        label: 'Role',
        options: [
          { label: 'Admin', value: 'admin' },
          { label: 'Member', value: 'member' },
        ],
      },
    },
    groups: {
      type: 'collection',
      collection: {
        itemSchema: {
          version: '1.0',
          fields: {
            items: {
              type: 'collection',
              collection: {
                itemSchema: {
                  version: '1.0',
                  fields: {
                    price: { type: 'number', value: 10, ui: { label: 'Price' } },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

export function createHolder<T>() {
  return { current: null as T | null };
}
