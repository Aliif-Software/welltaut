import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  effect,
  input,
  output,
  viewChild,
} from '@angular/core';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { json } from '@codemirror/lang-json';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';

import { playgroundCodeTheme } from '../../../../../shared/playground/code-editor-theme';

@Component({
  selector: 'app-code-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      #host
      [attr.data-testid]="testId() ?? null"
      [class]="
        readOnly()
          ? 'h-full min-h-0 w-full overflow-hidden rounded border border-dashed border-line bg-inset transition-colors'
          : 'h-full min-h-0 w-full overflow-hidden rounded border border-line-hover bg-surface focus-within:border-brand transition-colors'
      "
    ></div>
  `,
})
export class CodeEditorComponent implements AfterViewInit, OnDestroy {
  readonly value = input.required<string>();
  readonly readOnly = input(false);
  readonly ariaLabel = input.required<string>();
  readonly testId = input<string | undefined>(undefined);

  readonly valueChange = output<string>();
  readonly submitShortcut = output<void>();

  private readonly hostRef = viewChild.required<ElementRef<HTMLDivElement>>('host');
  private view: EditorView | null = null;
  private isSyncing = false;
  private lastEmitted = '';

  constructor() {
    effect(() => {
      const nextValue = this.value();
      if (!this.view || nextValue === this.lastEmitted) return;
      const currentDoc = this.view.state.doc.toString();
      if (currentDoc === nextValue) return;
      this.lastEmitted = nextValue;
      this.isSyncing = true;
      try {
        this.view.dispatch({
          changes: { from: 0, to: currentDoc.length, insert: nextValue },
        });
      } finally {
        this.isSyncing = false;
      }
    });
  }

  ngAfterViewInit(): void {
    const initialDoc = this.value();
    const isReadOnly = this.readOnly();
    this.lastEmitted = initialDoc;

    const state = EditorState.create({
      doc: initialDoc,
      extensions: [
        lineNumbers(),
        history(),
        json(),
        playgroundCodeTheme(isReadOnly),
        EditorView.lineWrapping,
        EditorState.readOnly.of(isReadOnly),
        EditorView.editable.of(!isReadOnly),
        EditorView.contentAttributes.of({ 'aria-label': this.ariaLabel() }),
        keymap.of([
          {
            key: 'Mod-Enter',
            run: () => {
              this.submitShortcut.emit();
              return true;
            },
          },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged || isReadOnly || this.isSyncing) return;
          const next = update.state.doc.toString();
          this.lastEmitted = next;
          this.valueChange.emit(next);
        }),
      ],
    });

    this.view = new EditorView({
      state,
      parent: this.hostRef().nativeElement,
    });
  }

  ngOnDestroy(): void {
    this.view?.destroy();
    this.view = null;
  }
}
