import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { json } from '@codemirror/lang-json';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { useCallback, useLayoutEffect, useRef } from 'react';

import { playgroundCodeTheme } from '../../../shared/playground/code-editor-theme';

export interface CodeEditorProps {
  readonly value: string;
  readonly onChange?: (next: string) => void;
  readonly onSubmit?: () => void;
  readonly readOnly?: boolean;
  readonly ariaLabel: string;
  readonly testId?: string;
}

export function CodeEditor({ value, onChange, onSubmit, readOnly = false, ariaLabel, testId }: CodeEditorProps) {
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
          playgroundCodeTheme(readOnly),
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
  // after commit via useLayoutEffect to avoid render-time DOM mutation or useEffect.
  useLayoutEffect(() => {
    const activeView = viewRef.current;
    if (!activeView || value === lastEmittedRef.current) return;
    const currentDoc = activeView.state.doc.toString();
    if (currentDoc === value) return;
    lastEmittedRef.current = value;
    isSyncingRef.current = true;
    try {
      activeView.dispatch({
        changes: { from: 0, to: currentDoc.length, insert: value },
      });
    } finally {
      isSyncingRef.current = false;
    }
  }, [ariaLabel, readOnly, value]);

  return (
    <div
      ref={containerRef}
      data-testid={testId}
      className={`h-full min-h-0 w-full overflow-hidden rounded border transition-colors ${
        readOnly ? 'border-dashed border-line bg-inset' : 'border-line-hover bg-surface focus-within:border-brand'
      }`}
    />
  );
}
