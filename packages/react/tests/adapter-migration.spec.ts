import * as adapter from '@welltaut/core/adapter';
import { expect, it } from 'vitest';

import * as versions from '../src/engine-version';

it('uses the Core adapter entry without the private M6 notification and version helpers', () => {
  for (const name of [
    'bumpEngineVersion',
    'registerEngineNotifier',
    'notifyEngineListeners',
    'publishEngineStoreSnapshot',
    'publishValidationStoreSnapshot',
    'publishIfUnpublishedChange',
    'subscribeSchemaChanges',
    'subscribeEngineStructure',
  ]) {
    expect(Object.hasOwn(versions, name)).toBe(false);
    expect(Object.hasOwn(adapter, name)).toBe(false);
  }
  expect(typeof adapter.subscribeAdapter).toBe('function');
  expect(typeof adapter.getAdapterSnapshot).toBe('function');
});
