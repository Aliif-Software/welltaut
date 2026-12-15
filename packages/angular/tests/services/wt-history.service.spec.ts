import '@angular/compiler';
import { MigrationPolicyKind, renamePath } from '@welltaut/core';
import { describe, expect, it } from 'vitest';

import { WtEngineService } from '../../src/services/wt-engine.service';
import { WtHistoryService } from '../../src/services/wt-history.service';
import { createFormScope } from '../helpers/form-scope';

describe('WtHistoryService', () => {
  it.each([false, true])(
    'migrates both stacks across compile with engine replacement %s',
    (replace) => {
      const service = new WtEngineService();
      const history = new WtHistoryService(service);
      try {
        service.compile({ a: { value: 1 } }, { schemaVersion: '1' });
        const old = service.getEngine();
        service.setValue('a', 2);
        service.setValue('a', 3);
        history.undo();
        history.migrate(
          {
            kind: MigrationPolicyKind.Transform,
            transform: (state) => ({ ...renamePath(state, 'a', 'b'), schemaVersion: '2' }),
          },
          () =>
            service.compile(
              { b: { value: 2 }, total: { rule: 'b * 5' } },
              {
                schemaVersion: '2',
                ...(replace ? { engineOptions: { logger: {} } } : {}),
              },
            ),
        );
        expect(service.getEngine() !== old).toBe(replace);
        expect(history.depth()).toEqual({ undo: 1, redo: 1 });
        expect(history.undo()).toBe(true);
        expect(service.getValue('total')).toBe(5);
        expect(history.redo()).toBe(true);
        expect(history.redo()).toBe(true);
        expect(service.getValue('total')).toBe(15);
        service.setValue('b', 4);
        expect(history.undo()).toBe(true);
        expect(service.getValue('b')).toBe(3);
        service.compile({ c: { value: 10 } });
        expect(history.depth()).toEqual({ undo: 0, redo: 0 });
      } finally {
        history.ngOnDestroy();
        service.ngOnDestroy();
      }
    },
  );

  it('preserves exact collection row keys and sparse indices across undo and redo', () => {
    const engineService = new WtEngineService();
    const history = new WtHistoryService(engineService);
    engineService.compile({
      items: { collection: { itemSchema: { name: { value: '' } } } },
    });

    engineService.appendItem('items', { name: 'first' });
    engineService.appendItem('items', { name: 'second' });
    const before = engineService.collectionRowKeys('items')();
    expect(before).toHaveLength(2);

    engineService.removeItem('items', 0);
    expect(engineService.collectionRowKeys('items')()).toEqual([before[1]]);
    expect(engineService.fieldPathForRowKey('items', before[1] as string, 'name')).toBe(
      'items[1].name',
    );

    expect(history.undo()).toBe(true);
    expect(engineService.collectionRowKeys('items')()).toEqual(before);
    expect(engineService.fieldPathForRowKey('items', before[0] as string, 'name')).toBe(
      'items[0].name',
    );
    expect(engineService.fieldPathForRowKey('items', before[1] as string, 'name')).toBe(
      'items[1].name',
    );

    expect(history.redo()).toBe(true);
    expect(engineService.collectionRowKeys('items')()).toEqual([before[1]]);
    expect(engineService.fieldPathForRowKey('items', before[0] as string, 'name')).toBe('');
    expect(engineService.fieldPathForRowKey('items', before[1] as string, 'name')).toBe(
      'items[1].name',
    );

    history.ngOnDestroy();
    engineService.ngOnDestroy();
  });

  it('constructs outside injection context and attaches after compile without attach()', () => {
    const engineService = new WtEngineService();
    const history = new WtHistoryService(engineService);

    expect(history.canUndo()).toBe(false);
    expect(() => engineService.setValue('a', 1)).toThrow(
      'Engine not compiled. Call compile() first.',
    );

    engineService.compile({ a: { value: 1 } });
    expect(history.canUndo()).toBe(false);

    engineService.setValue('a', 2);
    expect(history.canUndo()).toBe(true);
    expect(history.undo()).toBe(true);
    expect(engineService.getValue('a')).toBe(1);

    history.ngOnDestroy();
    engineService.ngOnDestroy();
  });

  it('attaches to the form engine and undoes edits', () => {
    const scope = createFormScope();
    scope.engineService.compile({ a: { value: 1 } });

    const history = scope.injector.get(WtHistoryService);
    history.attach();
    scope.engineService.setValue('a', 2);

    expect(history.canUndo()).toBe(true);
    expect(history.undo()).toBe(true);
    expect(scope.engineService.getValue('a')).toBe(1);

    scope.destroy();
  });

  it('reattaches and refreshes history signals after a recompile', () => {
    const scope = createFormScope();
    scope.engineService.compile({ a: { value: 1 } });

    const history = scope.injector.get(WtHistoryService);
    history.attach();
    scope.engineService.setValue('a', 2);
    expect(history.canUndo()).toBe(true);

    scope.engineService.compile({ a: { value: 1 } });
    expect(history.canUndo()).toBe(false);
    expect(history.depth()).toEqual({ undo: 0, redo: 0 });

    scope.engineService.setValue('a', 3);
    expect(history.canUndo()).toBe(true);
    expect(history.undo()).toBe(true);
    expect(scope.engineService.getValue('a')).toBe(1);

    scope.destroy();
  });
});
