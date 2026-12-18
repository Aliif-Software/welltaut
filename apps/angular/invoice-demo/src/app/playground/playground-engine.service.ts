import { Injectable, OnDestroy, signal } from '@angular/core';
import { WtFocusController, type FocusRequestResult } from '@welltaut/angular/runtime';
import {
  WtEngine,
  WtValidation,
  type ActionCommand,
  type AuthoringSchema,
  type ChangeSet,
  type WtSchema,
} from '@welltaut/core';
import { subscribeAdapter } from '@welltaut/core/adapter';

import { createDeterministicEngineConfig } from '../../../../../shared/playground/determinism';

/** Single deterministic engine owner for the Angular /playground route. */
@Injectable()
export class PlaygroundEngineService implements OnDestroy {
  readonly engine: WtEngine;
  readonly validation: WtValidation;
  readonly focusController = new WtFocusController(() => false);
  readonly version = signal(0);

  private readonly unsubscribe: () => void;

  constructor() {
    this.engine = new WtEngine(createDeterministicEngineConfig('pg-ng'));
    this.validation = new WtValidation(this.engine);
    this.focusController.syncOwner(this.engine);
    this.unsubscribe = subscribeAdapter(
      this.engine,
      () => {
        this.version.update((v) => v + 1);
      },
      this.validation,
    );
  }

  compile(schema: WtSchema | AuthoringSchema): void {
    this.engine.compile(schema);
    this.focusController.syncOwner(this.engine);
    this.version.update((v) => v + 1);
  }

  dispatch(command: ActionCommand): ChangeSet {
    return this.engine.dispatch(command);
  }

  requestFocus(path: string): FocusRequestResult {
    return this.focusController.requestFocus(path, this.engine);
  }

  cancelFocusRequest(): void {
    this.focusController.cancelFocusRequest();
  }

  registerFieldMount(path: string): () => void {
    return this.focusController.registerFieldMount(path);
  }

  registerFocusTarget(path: string, element: HTMLElement | null): () => void {
    return this.focusController.registerTarget(path, element);
  }

  ngOnDestroy(): void {
    this.focusController.dispose();
    this.unsubscribe();
    this.engine.destroy();
  }
}
