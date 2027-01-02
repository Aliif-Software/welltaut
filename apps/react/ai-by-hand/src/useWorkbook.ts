import { useWtEngine } from '@welltaut/react';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { canonicalDecimal, EngineHistory, EngineTransitions, type ChangeSet } from 'welltaut';

import type { DemoProps } from '../../../site/src/demos/contract';
import { set } from './engine/commands';
import { buildLesson, blockDependencies } from './engine/lessons';

function changes(result: ChangeSet) {
  const error = Object.values(result.errors)[0];
  if (error) throw new Error(`${error.path} · ${error.message}`);
  return Object.fromEntries(Object.entries(result.changes).map(([key, value]) => [key, String(value)]));
}

export function useWorkbook(index: number, onTrace?: DemoProps['onTrace']) {
  const [{ workbook, targets, options }] = useState(() => buildLesson(index));
  const settings = useMemo(
    () => (onTrace ? { ...options, engineOptions: { ...options.engineOptions, onTrace } } : options),
    [options, onTrace],
  );
  const { engine, validation } = useWtEngine(workbook.schema, settings);
  const history = useMemo(() => new EngineHistory(engine, { maxDepth: 200 }), [engine]);
  const historyState = useSyncExternalStore(
    useCallback((notify) => history.subscribe(notify), [history]),
    useCallback(() => history.getSnapshot(), [history]),
  );
  const links = useMemo(() => blockDependencies(engine, workbook.blocks), [engine, workbook]);
  const transitions = useMemo(
    () =>
      workbook.condition
        ? new EngineTransitions(validation, { advance: { condition: workbook.condition, updates: workbook.updates } })
        : undefined,
    [validation, workbook],
  );
  const [preview, stage] = useState<Record<string, string>>({});
  const [error, warn] = useState('');
  const [trialError, reportTrial] = useState('');
  const clear = useCallback(() => {
    reportTrial('');
    stage((current) => (Object.keys(current).length ? {} : current));
  }, []);
  useEffect(
    () =>
      engine.subscribe(() => {
        clear();
        warn('');
      }),
    [engine, clear],
  );
  const board = engine.getBlackboard();
  function value(path: string) {
    const node = board.get(path);
    if (node?.kind === 'error') return 'Error';
    return String(node?.value ?? '');
  }
  const read = (path: string) => preview[path] ?? value(path);
  const change = useCallback(
    (path: string, payload: number | string, trial = false) => {
      clear();
      warn('');
      try {
        const normalized = canonicalDecimal(String(payload), engine.getDecimalOptions());
        if (engine.explain(path).value === normalized) return;
        const result = validation.validateFieldValue(path, normalized);
        if (!result.valid) throw new Error(result.errors[0]?.message ?? 'Invalid input');
        const commands = [set(path, normalized)];
        if (workbook.schema.trained && path !== 'lr_0_0' && path !== 'optimizer') commands.push(set('trained', 0));
        if (workbook.challengeParameters.has(path) && engine.explain('challenge').value === '1') {
          commands.push(set('edits', String(engine.explain('nextEdits').value)));
        }
        const pending = engine.withPreview(commands, (_, cs) => changes(cs));
        if (trial) stage(pending);
        else engine.execute(commands);
      } catch (cause) {
        (trial ? reportTrial : warn)(String(cause));
      }
    },
    [clear, engine, validation, workbook],
  );
  function advance(count: number, trial = false) {
    if (!transitions) return;
    clear();
    warn('');
    try {
      if (trial) {
        const result = transitions.previewTransition('advance');
        if (result) stage(changes(result));
      } else transitions.repeat('advance', count);
    } catch (cause) {
      (trial ? reportTrial : warn)(String(cause));
    }
  }
  return {
    workbook,
    targets,
    engine,
    validation,
    links,
    read,
    value,
    preview,
    clear,
    change,
    advance,
    history,
    historyState,
    error: trialError || error,
  };
}
