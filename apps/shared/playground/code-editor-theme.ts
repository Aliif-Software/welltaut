import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { tags } from '@lezer/highlight';

const jsonHighlighting = syntaxHighlighting(
  HighlightStyle.define([
    { tag: tags.propertyName, color: 'var(--color-code-key)' },
    { tag: tags.string, color: 'var(--color-code-string)' },
    { tag: tags.number, color: 'var(--color-code-number)' },
    { tag: [tags.bool, tags.null], color: 'var(--color-code-literal)' },
    { tag: [tags.bracket, tags.separator], color: 'var(--color-code-punctuation)' },
  ]),
);

const editorTheme = EditorView.theme({
  '&': {
    color: 'var(--color-foreground)',
    fontSize: '0.8125rem',
    height: '100%',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  },
  '.cm-content': {
    caretColor: 'var(--color-brand)',
    padding: '0.5rem 0',
  },
  '.cm-content ::selection': {
    backgroundColor: 'var(--color-code-selection)',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'inherit',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--color-inset)',
    color: 'var(--color-muted)',
    borderRight: '1px solid var(--color-line)',
    userSelect: 'none',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--color-surface-hover)',
    color: 'var(--color-foreground)',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--color-surface-hover)',
  },
  '&.cm-focused': {
    outline: 'none',
  },
});

const editableTheme = EditorView.theme({
  '&': { backgroundColor: 'var(--color-input-bg)' },
});

const readOnlyTheme = EditorView.theme({
  '&': { backgroundColor: 'var(--color-inset)' },
});

export function playgroundCodeTheme(readOnly: boolean) {
  return [editorTheme, jsonHighlighting, readOnly ? readOnlyTheme : editableTheme];
}
