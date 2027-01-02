#!/usr/bin/env bash
set -euo pipefail
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
CORE_TGZ="$(pnpm --dir packages/core pack --pack-destination "$TMP_DIR" | tail -n 1)"
REACT_TGZ="$(pnpm --dir packages/react pack --pack-destination "$TMP_DIR" | tail -n 1)"
npm install --prefix "$TMP_DIR" "$CORE_TGZ" "$REACT_TGZ" react@^18.3.1 react-dom@^18.3.1 jsdom --no-audit --no-fund
node --input-type=module -e "
  import { createRequire } from 'node:module';
  const require = createRequire('$TMP_DIR/package.json');
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id=\"root\"></div></body></html>');
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  const React = require('react');
  const ReactDOM = require('react-dom');
  const { createRoot } = require('react-dom/client');
  const { WtForm, WtField } = require('@welltaut/react');
  if (!React.version.startsWith('18.')) throw new Error('Expected React 18, got ' + React.version);
  const container = document.getElementById('root');
  const root = createRoot(container);
  const schema = {
    version: '1.0',
    fields: {
      price: { type: 'number', value: 25 },
      qty: { type: 'number', value: 4 },
      total: { type: 'computed', rule: 'price * qty' }
    }
  };
  const { CommandType, InvalidNumericDraftMessage } = require('@welltaut/core');
  const errors = [];
  const originalConsoleError = console.error;
  console.error = (...args) => {
    errors.push(args.map(String).join(' '));
    originalConsoleError(...args);
  };
  let engine;
  let validation;
  const render = (showPrice) => ReactDOM.flushSync(() => {
    root.render(
      React.createElement(WtForm, { schema, onValidSubmit: () => {} }, (api) => {
        engine = api.engine;
        validation = api.validation;
        return React.createElement(
          React.Fragment,
          null,
          showPrice ? React.createElement(WtField, { path: 'price' }) : null,
          React.createElement(WtField, { path: 'total' })
        );
      })
    );
  });
  const setInputValue = (input, value) => {
    const descriptor = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value');
    descriptor.set.call(input, value);
    ReactDOM.flushSync(() => input.dispatchEvent(new dom.window.Event('input', { bubbles: true })));
  };
  render(true);
  const output = container.querySelector('[data-wt-computed=\"total\"]')?.textContent;
  if (output !== '100') throw new Error('Expected computed total 100 under React 18, got ' + output);
  const price = container.querySelector('input[data-wt-input-path=\"price\"]');
  if (!price || !engine || !validation) throw new Error('Expected the mounted price field and validation');
  if (price.type !== 'text' || price.getAttribute('inputmode') !== 'decimal') {
    throw new Error('Expected text-backed decimal input under React 18');
  }
  setInputValue(price, '1e-');
  const scope = ['price'];
  const status = validation.getValidationStatus(scope);
  if (
    status.ready ||
    !status.errorsByPath.price?.includes(InvalidNumericDraftMessage) ||
    validation.getFieldSlice('price').draft?.text !== '1e-'
  ) {
    throw new Error('Expected the React 18 numeric draft to block readiness');
  }
  render(false);
  if (validation.getValidationStatus(scope).ready) {
    throw new Error('Expected the React 18 draft to persist across conditional unmount');
  }
  render(true);
  const remounted = container.querySelector('input[data-wt-input-path=\"price\"]');
  if (!remounted || remounted.value !== '1e-') {
    throw new Error('Expected remounted React 18 input to restore rejected draft text');
  }
  ReactDOM.flushSync(() => engine.dispatch({ type: CommandType.Reset, path: 'price' }));
  if (!validation.getValidationStatus(scope).ready || remounted.value !== '25') {
    throw new Error('Expected committed reset to clear the React 18 numeric draft');
  }
  if (errors.some(message => /callback ref|cleanup function/i.test(message))) {
    throw new Error('Unexpected React 18 callback ref warning');
  }
  root.unmount();
  console.log('React ' + React.version + ' compat passed');
"
