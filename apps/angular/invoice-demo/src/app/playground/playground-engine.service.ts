import { Injectable, OnDestroy, signal } from '@angular/core';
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
  readonly version = signal(0);

  private readonly unsubscribe: () => void;

  constructor() {
    this.engine = new WtEngine(createDeterministicEngineConfig('pg-ng'));
    this.validation = new WtValidation(this.engine);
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
    this.version.update((v) => v + 1);
  }

  dispatch(command: ActionCommand): ChangeSet {
    return this.engine.dispatch(command);
  }

  ngOnDestroy(): void {
    this.unsubscribe();
    this.engine.destroy();
  }
}
