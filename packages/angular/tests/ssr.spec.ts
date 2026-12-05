import '@angular/compiler';
import { NgModule, createEnvironmentInjector, createNgModule } from '@angular/core';
import { CommandOrigin, CommandType, HiddenValueBehavior, type WtSchema } from '@welltaut/core';
import { describe, expect, it } from 'vitest';

import { WtEngineService, provideWtEngine } from '../src/services/wt-engine.service';
import { WtFormService, provideWtForm } from '../src/services/wt-form.service';
import { WtHistoryService, provideWtHistory } from '../src/services/wt-history.service';

@NgModule()
class SsrRootModule {}

describe('Angular SSR / non-DOM runtime smoke test', () => {
  it('compiles, dispatches, evaluates visibility, and undoes/redoes without DOM globals', () => {
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');

    const schema: WtSchema = {
      subtotal: { value: 500 },
      discountRate: {
        value: 0.1,
        visibility: { rule: 'subtotal > 1000', onHide: HiddenValueBehavior.Omit },
      },
      promoCode: {
        value: 'VIP',
        visibility: { rule: 'subtotal > 1000', onHide: HiddenValueBehavior.Reset },
      },
      discount: { rule: 'subtotal * COALESCE(discountRate, 0)' },
      total: { rule: 'subtotal - discount' },
    };

    const rootModuleRef = createNgModule(SsrRootModule);
    const injector = createEnvironmentInjector(
      [...provideWtEngine(schema), provideWtHistory()],
      rootModuleRef.injector,
    );

    try {
      const engine = injector.get(WtEngineService);
      const history = injector.get(WtHistoryService);

      expect(engine.isCompiled()).toBe(true);
      expect(engine.isFieldVisible('discountRate')).toBe(false);
      expect(engine.isFieldVisible('promoCode')).toBe(false);
      expect(engine.getValue('promoCode')).toBeNull();
      expect(engine.getValue('discount')).toBe(0);
      expect(engine.getValue('total')).toBe(500);
      expect(history.canUndo()).toBe(false);

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'subtotal',
        payload: 2000,
        origin: CommandOrigin.User,
      });

      expect(engine.isFieldVisible('discountRate')).toBe(true);
      expect(engine.isFieldVisible('promoCode')).toBe(true);
      expect(engine.evaluateVisibility()).toMatchObject({
        subtotal: true,
        discountRate: true,
        promoCode: true,
        discount: true,
        total: true,
      });
      expect(engine.getValue('discount')).toBe(200);
      expect(engine.getValue('total')).toBe(1800);
      expect(history.canUndo()).toBe(true);

      expect(history.undo()).toBe(true);
      expect(engine.isFieldVisible('discountRate')).toBe(false);
      expect(engine.getValue('total')).toBe(500);
      expect(history.canRedo()).toBe(true);

      expect(history.redo()).toBe(true);
      expect(engine.isFieldVisible('discountRate')).toBe(true);
      expect(engine.getValue('total')).toBe(1800);
    } finally {
      injector.destroy();
      rootModuleRef.destroy();
    }
  });

  it('scopes form DOM ID prefixes per root injector for deterministic SSR hydration', () => {
    const requestOneRoot = createNgModule(SsrRootModule);
    const requestOneFirstFormInjector = createEnvironmentInjector(
      [...provideWtForm()],
      requestOneRoot.injector,
    );
    const requestOneSecondFormInjector = createEnvironmentInjector(
      [...provideWtForm()],
      requestOneRoot.injector,
    );

    const requestTwoRoot = createNgModule(SsrRootModule);
    const requestTwoFirstFormInjector = createEnvironmentInjector(
      [...provideWtForm()],
      requestTwoRoot.injector,
    );

    try {
      const req1Form1 = requestOneFirstFormInjector.get(WtFormService);
      const req1Form2 = requestOneSecondFormInjector.get(WtFormService);
      const req2Form1 = requestTwoFirstFormInjector.get(WtFormService);

      expect(req1Form1.getFieldIdPrefix()).toBe('wt-form-1');
      expect(req1Form2.getFieldIdPrefix()).toBe('wt-form-2');
      expect(req2Form1.getFieldIdPrefix()).toBe('wt-form-1');
    } finally {
      requestOneFirstFormInjector.destroy();
      requestOneSecondFormInjector.destroy();
      requestOneRoot.destroy();
      requestTwoFirstFormInjector.destroy();
      requestTwoRoot.destroy();
    }
  });
});
