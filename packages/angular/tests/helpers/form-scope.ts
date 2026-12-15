import '@angular/compiler';
import { DestroyRef, Injector, StaticProvider, runInInjectionContext } from '@angular/core';

import { NgWtField, NgWtSchema } from '../../src/schema-transform';
import { WtEngineService } from '../../src/services/wt-engine.service';
import { WtFormService, provideWtForm } from '../../src/services/wt-form.service';

export interface TestDestroyRef {
  destroyRef: DestroyRef;
  destroy: () => void;
}

/** Minimal DestroyRef for headless component/service tests. */
export function createTestDestroyRef(): TestDestroyRef {
  let isDestroyed = false;
  const callbacks: Array<() => void> = [];
  const destroyRef: DestroyRef = {
    get destroyed() {
      return isDestroyed;
    },
    onDestroy: (callback: () => void) => {
      callbacks.push(callback);
      return () => {};
    },
  };
  return {
    destroyRef,
    destroy: () => {
      isDestroyed = true;
      callbacks.forEach((callback) => callback());
    },
  };
}

function toStaticProviders(): StaticProvider[] {
  return provideWtForm().map((provider) =>
    typeof provider === 'function'
      ? ({ provide: provider, useClass: provider, deps: [] } as StaticProvider)
      : (provider as StaticProvider),
  );
}

/** Form-scoped injector with real services and a controllable DestroyRef. */
export function createFormScope(extraProviders: StaticProvider[] = []) {
  const { destroyRef, destroy: destroyRefCallbacks } = createTestDestroyRef();
  const injector = Injector.create({
    providers: [
      ...toStaticProviders(),
      ...extraProviders,
      { provide: DestroyRef, useValue: destroyRef },
    ],
  });
  const engineService = injector.get(WtEngineService);
  const formService = runInInjectionContext(injector, () => new WtFormService());

  return {
    injector,
    engineService,
    formService,
    requireField(path: string) {
      const field = formService.getField(path);
      if (!field) throw new Error(`Expected a form field at ${path}`);
      return field;
    },
    destroyRef,
    destroy: () => {
      destroyRefCallbacks();
      formService.ngOnDestroy();
      engineService.ngOnDestroy();
    },
  };
}

/** Child injector overriding services with the scope's instances. */
export function createChildInjector(parent: Injector, overrides: StaticProvider[]): Injector {
  return Injector.create({ parent, providers: overrides });
}

export function fieldSignal(schema: NgWtSchema, path: string) {
  return schema.fields[path] as NgWtField | undefined;
}
