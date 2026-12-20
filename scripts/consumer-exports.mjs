// M6 keeps the published helpers. The old React bookkeeping and Core's
// implementation symbols must remain unreachable through all public entries.
const privateObservation = [
  'bumpEngineVersion',
  'registerEngineNotifier',
  'notifyEngineListeners',
  'subscribeSchemaChanges',
  'publishEngineStoreSnapshot',
  'publishValidationStoreSnapshot',
  'publishIfUnpublishedChange',
  'subscribeEngineStructure',
  'getEngineStoreSnapshot',
  'EngineStoreSnapshot',
  'registerEngineValidation',
  'subscribeEngineField',
  'subscribeCollection',
  'EngineSignals',
  'AdapterPublisher',
  'ENGINE_INTERNAL_HOST',
  'NOTIFY_VALIDATION_STATUS',
  'STAGE_ASYNC',
];
const observationEntries = [
  '@welltaut/core',
  'welltaut',
  '@welltaut/core/adapter',
  'welltaut/adapter',
  '@welltaut/react',
  '@welltaut/angular',
  '@welltaut/angular/runtime',
];
const adapterOnly = ['AdapterSnapshot', 'AdapterEvent', 'getAdapterSnapshot', 'subscribeAdapter'];
export const forbiddenImports = observationEntries.flatMap((entry) =>
  [...privateObservation, ...(entry.endsWith('/adapter') ? [] : adapterOnly)].map((name) => ({ entry, name })),
);
