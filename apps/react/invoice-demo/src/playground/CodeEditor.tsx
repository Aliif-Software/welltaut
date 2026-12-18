import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { json } from '@codemirror/lang-json';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { useCallback, useRef } from 'react';

export interface CodeEditorProps {
  readonly value: string;
  readonly onChange?: (next: string) => void;
  readonly onSubmit?: () => void;
  readonly readOnly?: boolean;
  readonly ariaLabel: string;
  readonly testId?: string;
}

const editableTheme = EditorView.theme({
  '&': { backgroundColor: 'var(--color-input-bg)' },
});

const readOnlyTheme = EditorView.theme({
  '&': { backgroundColor: 'var(--color-page)', color: 'var(--color-muted)' },
});

const playgroundTheme = EditorView.theme({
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
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'inherit',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--color-page)',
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
  '.cm-selectionBackground': {
    backgroundColor: 'var(--color-brand-soft)',
  },
  '&.cm-focused': {
    outline: 'none',
  },
});

export function CodeEditor({
  value,
  onChange,
  onSubmit,
  readOnly = false,
  ariaLabel,
  testId,
}: CodeEditorProps) {
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onSubmitRef = useRef(onSubmit);
  const lastEmittedRef = useRef(value);
  const isSyncingRef = useRef(false);
  onChangeRef.current = onChange;
  onSubmitRef.current = onSubmit;

  const containerRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      const state = EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          history(),
          json(),
          playgroundTheme,
          readOnly ? readOnlyTheme : editableTheme,
          EditorView.lineWrapping,
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
          EditorView.contentAttributes.of({ 'aria-label': ariaLabel }),
          keymap.of([
            {
              key: 'Mod-Enter',
              run: () => {
                if (onSubmitRef.current) {
                  onSubmitRef.current();
                  return true;
                }
                return false;
              },
            },
            ...defaultKeymap,
            ...historyKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged || readOnly || isSyncingRef.current) return;
            const next = update.state.doc.toString();
            lastEmittedRef.current = next;
            onChangeRef.current?.(next);
          }),
        ],
      });
      const view = new EditorView({ state, parent: node });
      viewRef.current = view;
      lastEmittedRef.current = value;
      return () => {
        view.destroy();
        viewRef.current = null;
      };
    },
    // Mount once per readOnly/ariaLabel identity; external doc sync happens below.
    [ariaLabel, readOnly],
  );

  // Sync external value updates (e.g., preset change, Sync from Form, read-only output)
  // without useEffect or clobbering active typing.
  const activeView = viewRef.current;
  if (activeView && value !== lastEmittedRef.current) {
    const currentDoc = activeView.state.doc.toString();
    if (currentDoc !== value) {
      lastEmittedRef.current = value;
      isSyncingRef.current = true;
      try {
        activeView.dispatch({
          changes: { from: 0, to: currentDoc.length, insert: value },
        });
      } finally {
        isSyncingRef.current = false;
      }
    }
  }

  return (
    <div
      ref={containerRef}
      data-testid={testId}
      className={`h-full min-h-0 w-full overflow-hidden rounded border transition-colors ${
        readOnly
          ? 'border-dashed border-line bg-page opacity-80'
          : 'border-line-hover bg-surface focus-within:border-brand'
      }`}
    />
  );
}
