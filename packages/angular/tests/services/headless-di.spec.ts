import '@angular/compiler';
import { InjectionToken, Type, runInInjectionContext } from '@angular/core';
import { describe, expect, it } from 'vitest';

import { WtEngineService } from '../../src/services/wt-engine.service';
import {
  WtFieldRegistryService,
  provideWtFieldRenderers,
} from '../../src/services/wt-field-registry.service';
import { WtFormService, provideWtForm } from '../../src/services/wt-form.service';
import { WtHistoryService } from '../../src/services/wt-history.service';
import { tryInjectOptional } from '../../src/try-inject';
import { createTestInjector } from '../helpers/test-injector';

describe('headless Angular DI safety', () => {
  it('returns null outside an injection context and rethrows unrelated provider errors', () => {
    const token = new InjectionToken<string>('HEADLESS_TEST_TOKEN');
    expect(tryInjectOptional(token)).toBeNull();

    const failingToken = new InjectionToken<string>('FAILING_PROVIDER_TOKEN');
    const injector = createTestInjector([
      {
        provide: failingToken,
        useFactory: () => {
          throw new Error('Factory boom');
        },
      },
    ]);

    try {
      expect(() => runInInjectionContext(injector, () => tryInjectOptional(failingToken))).toThrow(
        'Factory boom',
      );
    } finally {
      injector.destroy();
    }
  });

  it('constructs WtHistoryService headlessly with computed signals and attaches after compile', () => {
    const engineService = new WtEngineService();
    const history = new WtHistoryService(engineService);

    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(false);
    expect(history.depth()).toEqual({ undo: 0, redo: 0 });

    engineService.compile({ a: { value: 1 } });
    expect(history.canUndo()).toBe(false);

    engineService.setValue('a', 2);
    expect(history.canUndo()).toBe(true);
    expect(history.depth()).toEqual({ undo: 1, redo: 0 });

    expect(history.undo()).toBe(true);
    expect(engineService.getValue('a')).toBe(1);
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(true);
    expect(history.depth()).toEqual({ undo: 0, redo: 1 });

    expect(history.redo()).toBe(true);
    expect(engineService.getValue('a')).toBe(2);

    history.ngOnDestroy();
    engineService.ngOnDestroy();
  });

  it('resolves provideWtForm() and provideWtFieldRenderers() via factory providers in EnvironmentInjector', () => {
    class CustomRenderer {}
    const injector = createTestInjector([
      ...provideWtForm(),
      ...provideWtFieldRenderers({
        custom: CustomRenderer as Type<unknown>,
      }),
    ]);

    try {
      const engine = injector.get(WtEngineService);
      const form = injector.get(WtFormService);
      const history = injector.get(WtHistoryService);
      const registry = injector.get(WtFieldRegistryService);

      form.createForm({
        version: '1.0',
        fields: {
          amount: { type: 'number', value: 10 },
        },
      });
      engine.setValue('amount', 25);

      expect(engine.getValue('amount')).toBe(25);
      expect(history.canUndo()).toBe(true);
      expect(registry.get('custom')).toBe(CustomRenderer);

      // Direct construction outside DI falls back to built-in renderers without NG0203
      const headlessRegistry = new WtFieldRegistryService();
      expect(headlessRegistry.has('text')).toBe(true);
      expect(headlessRegistry.has('custom')).toBe(false);
    } finally {
      injector.destroy();
    }
  });
});
