import { performance } from 'node:perf_hooks';
import process from 'node:process';

import {
  CommandOrigin,
  CommandType,
  WtEngine,
  EngineHistory,
  HiddenValueBehavior,
  PrecisionMode,
} from '../dist/index.mjs';
const P50 = 0.5;
const P95 = 0.95;
const P99 = 0.99;

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx] ?? 0;
}

export function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    samples: sorted.length,
    p50: percentile(sorted, P50),
    p95: percentile(sorted, P95),
    p99: percentile(sorted, P99),
  };
}

function maybeGc() {
  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
  }
}

export function benchmarkFlatGraph(fieldCount, samples) {
  const pairs = Math.floor(fieldCount / 2);
  const schema = {};
  for (let i = 0; i < pairs; i += 1) {
    schema[`in_${i}`] = { value: i };
    schema[`out_${i}`] = { rule: `in_${i} * 2 + 1` };
  }

  maybeGc();
  const heapBefore = process.memoryUsage().heapUsed;
  const engine = new WtEngine();
  const compileStart = performance.now();
  engine.compile(schema);
  const compileMs = performance.now() - compileStart;
  const heapAfter = process.memoryUsage().heapUsed;

  // Warmup
  for (let i = 0; i < 20; i += 1) {
    engine.dispatch({
      type: CommandType.SetValue,
      path: `in_${i % pairs}`,
      payload: i + 1000,
      origin: CommandOrigin.User,
    });
  }

  const timings = [];
  let evaluatedNodes = 0;
  for (let i = 0; i < samples; i += 1) {
    const idx = i % pairs;
    const start = performance.now();
    const cs = engine.dispatch({
      type: CommandType.SetValue,
      path: `in_${idx}`,
      payload: i + 10000,
      origin: CommandOrigin.User,
    });
    timings.push(performance.now() - start);
    evaluatedNodes = Math.max(0, Object.keys(cs.changes).length - 1);
  }

  engine.destroy();
  return {
    label: `${fieldCount.toLocaleString()} fields`,
    compileMs,
    ...summarize(timings),
    evaluatedNodes,
    heapDelta: heapAfter - heapBefore,
  };
}

export function benchmarkDeepChain(depth, samples) {
  const schema = { n0: { value: 1 } };
  for (let i = 1; i <= depth; i += 1) {
    schema[`n${i}`] = { rule: `n${i - 1} + 1` };
  }

  maybeGc();
  const heapBefore = process.memoryUsage().heapUsed;
  const engine = new WtEngine();
  const compileStart = performance.now();
  engine.compile(schema);
  const compileMs = performance.now() - compileStart;
  const heapAfter = process.memoryUsage().heapUsed;

  // Warmup
  const warmupCount = depth >= 5_000 ? 5 : 10;
  for (let i = 0; i < warmupCount; i += 1) {
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'n0',
      payload: i + 10,
      origin: CommandOrigin.User,
    });
  }

  const timings = [];
  let evaluatedNodes = 0;
  for (let i = 0; i < samples; i += 1) {
    const start = performance.now();
    const cs = engine.dispatch({
      type: CommandType.SetValue,
      path: 'n0',
      payload: i + 1000,
      origin: CommandOrigin.User,
    });
    timings.push(performance.now() - start);
    evaluatedNodes = Math.max(0, Object.keys(cs.changes).length - 1);
  }

  engine.destroy();
  return {
    label: `${depth.toLocaleString()} levels`,
    compileMs,
    ...summarize(timings),
    evaluatedNodes,
    heapDelta: heapAfter - heapBefore,
  };
}

function createCollectionEngine(rowCount, precision = PrecisionMode.Standard) {
  const decimal = precision === PrecisionMode.Decimal;
  const engine = new WtEngine();
  engine.compile({
    items: {
      collection: {
        itemSchema: {
          qty: { value: 1 },
          price: decimal ? { precision, value: '10' } : { value: 10 },
          lineTotal: { rule: 'qty * price' },
        },
      },
    },
    grandTotal: { rule: 'SUM(items[*].lineTotal)' },
  });

  engine.batch((dispatch) => {
    for (let i = 0; i < rowCount; i += 1) {
      dispatch({
        type: CommandType.AppendItem,
        path: 'items',
        payload: { qty: 1, price: decimal ? String((i % 50) + 1) : (i % 50) + 1 },
      });
    }
  });
  return engine;
}

export function benchmarkCollections(rowCount, editSamples, structuralSamples) {
  maybeGc();
  const heapBefore = process.memoryUsage().heapUsed;
  const engine = createCollectionEngine(rowCount);
  const heapAfter = process.memoryUsage().heapUsed;

  const targetRow = Math.floor(rowCount / 2);

  // Warmup for edits and structural operations
  const warmupCount = rowCount >= 10_000 ? 5 : 10;
  for (let i = 0; i < warmupCount; i += 1) {
    engine.dispatch({
      type: CommandType.SetValue,
      path: `items[${targetRow}].qty`,
      payload: i + 100,
      origin: CommandOrigin.User,
    });
    engine.appendItem('items', { qty: 2, price: 25 });
    const rows = engine.getCollectionRows('items');
    const lastKey = rows[rows.length - 1]?.key;
    if (lastKey) {
      engine.removeItemByKey('items', lastKey);
    }
  }

  const editTimings = [];
  let editEvaluatedNodes = 0;
  for (let i = 0; i < editSamples; i += 1) {
    const start = performance.now();
    const cs = engine.dispatch({
      type: CommandType.SetValue,
      path: `items[${targetRow}].qty`,
      payload: i + 2,
      origin: CommandOrigin.User,
    });
    editTimings.push(performance.now() - start);
    editEvaluatedNodes = Math.max(0, Object.keys(cs.changes).length - 1);
  }

  const appendTimings = [];
  const removeTimings = [];
  for (let i = 0; i < structuralSamples; i += 1) {
    const appendStart = performance.now();
    engine.appendItem('items', { qty: 2, price: 25 });
    appendTimings.push(performance.now() - appendStart);

    const rows = engine.getCollectionRows('items');
    const lastKey = rows[rows.length - 1]?.key;
    if (lastKey) {
      const removeStart = performance.now();
      engine.removeItemByKey('items', lastKey);
      removeTimings.push(performance.now() - removeStart);
    }
  }

  engine.destroy();
  return {
    rowCount,
    heapDelta: heapAfter - heapBefore,
    edit: { ...summarize(editTimings), evaluatedNodes: editEvaluatedNodes },
    append: summarize(appendTimings),
    removeByKey: summarize(removeTimings),
  };
}

export function benchmarkDecimalCollectionHistory(rowCount, samples) {
  const engine = createCollectionEngine(rowCount, PrecisionMode.Decimal);
  const midpoint = Math.floor(rowCount / 2);
  const edit = (qty) => engine.dispatch({ type: CommandType.SetValue, path: `items[${midpoint}].qty`, payload: qty });
  const measure = (firstQuantity) => {
    for (let i = 0; i < 20; i += 1) edit(firstQuantity + i);
    maybeGc();
    const timings = [];
    for (let i = 0; i < samples; i += 1) {
      const start = performance.now();
      edit(firstQuantity + 20 + i);
      timings.push(performance.now() - start);
    }
    return summarize(timings);
  };
  const withoutHistory = measure(100);
  const history = new EngineHistory(engine);
  history.attach();
  const withHistory = measure(1000);
  history.detach();
  engine.destroy();
  return { rowCount, withoutHistory, withHistory };
}

export function benchmarkNestedCollections(groupCount, itemsPerGroup, samples) {
  maybeGc();
  const heapBefore = process.memoryUsage().heapUsed;
  const engine = new WtEngine();
  engine.compile({
    groups: {
      collection: {
        itemSchema: {
          rate: { value: 1.1 },
          items: {
            collection: {
              itemSchema: {
                qty: { value: 1 },
                price: { value: 10 },
                lineTotal: { rule: 'qty * price * $parent.rate' },
              },
            },
          },
        },
      },
    },
    grandTotal: { rule: 'SUM(groups[*].items[*].lineTotal)' },
  });

  engine.batch((dispatch) => {
    for (let g = 0; g < groupCount; g += 1) {
      dispatch({ type: CommandType.AppendItem, path: 'groups', payload: { rate: 1.05 } });
      for (let k = 0; k < itemsPerGroup; k += 1) {
        dispatch({
          type: CommandType.AppendItem,
          path: `groups[${g}].items`,
          payload: { qty: 1, price: (k % 20) + 1 },
        });
      }
    }
  });
  const heapAfter = process.memoryUsage().heapUsed;

  const targetGroup = Math.floor(groupCount / 2);
  const targetItem = Math.floor(itemsPerGroup / 2);

  // Warmup
  for (let i = 0; i < 10; i += 1) {
    engine.dispatch({
      type: CommandType.SetValue,
      path: `groups[${targetGroup}].items[${targetItem}].qty`,
      payload: i + 100,
      origin: CommandOrigin.User,
    });
    engine.dispatch({
      type: CommandType.SetValue,
      path: `groups[${targetGroup}].rate`,
      payload: 1.05 + ((i % 5) + 1) * 0.01,
      origin: CommandOrigin.User,
    });
  }

  const leafTimings = [];
  let leafEvaluatedNodes = 0;
  for (let i = 0; i < samples; i += 1) {
    const start = performance.now();
    const cs = engine.dispatch({
      type: CommandType.SetValue,
      path: `groups[${targetGroup}].items[${targetItem}].qty`,
      payload: i + 2,
      origin: CommandOrigin.User,
    });
    leafTimings.push(performance.now() - start);
    leafEvaluatedNodes = Math.max(0, Object.keys(cs.changes).length - 1);
  }

  const parentTimings = [];
  let parentEvaluatedNodes = 0;
  for (let i = 0; i < samples; i += 1) {
    const start = performance.now();
    const cs = engine.dispatch({
      type: CommandType.SetValue,
      path: `groups[${targetGroup}].rate`,
      payload: 1.05 + ((i % 10) + 1) * 0.01,
      origin: CommandOrigin.User,
    });
    parentTimings.push(performance.now() - start);
    parentEvaluatedNodes = Math.max(0, Object.keys(cs.changes).length - 1);
  }

  engine.destroy();
  return {
    totalItems: groupCount * itemsPerGroup,
    heapDelta: heapAfter - heapBefore,
    leaf: { ...summarize(leafTimings), evaluatedNodes: leafEvaluatedNodes },
    parent: { ...summarize(parentTimings), evaluatedNodes: parentEvaluatedNodes },
  };
}

export function benchmarkBatchVsIndividual(commandCount, samples) {
  const schema = {};
  for (let i = 0; i < commandCount; i += 1) {
    schema[`f_${i}`] = { value: 0 };
    schema[`d_${i}`] = { rule: `f_${i} * 2` };
  }

  const engineA = new WtEngine();
  engineA.compile(schema);
  const engineB = new WtEngine();
  engineB.compile(schema);

  // Warmup
  for (let w = 0; w < 5; w += 1) {
    const baseVal = (w + 1) * 1000;
    for (let i = 0; i < commandCount; i += 1) {
      engineA.dispatch({
        type: CommandType.SetValue,
        path: `f_${i}`,
        payload: baseVal + i,
        origin: CommandOrigin.User,
      });
    }
    engineB.batch((dispatch) => {
      for (let i = 0; i < commandCount; i += 1) {
        dispatch({
          type: CommandType.SetValue,
          path: `f_${i}`,
          payload: baseVal + i,
          origin: CommandOrigin.User,
        });
      }
    });
  }

  const individualTimings = [];
  const batchTimings = [];

  for (let s = 0; s < samples; s += 1) {
    const baseVal = (s + 1) * 10;

    const indStart = performance.now();
    for (let i = 0; i < commandCount; i += 1) {
      engineA.dispatch({
        type: CommandType.SetValue,
        path: `f_${i}`,
        payload: baseVal + i,
        origin: CommandOrigin.User,
      });
    }
    individualTimings.push(performance.now() - indStart);

    const batchStart = performance.now();
    engineB.batch((dispatch) => {
      for (let i = 0; i < commandCount; i += 1) {
        dispatch({
          type: CommandType.SetValue,
          path: `f_${i}`,
          payload: baseVal + i,
          origin: CommandOrigin.User,
        });
      }
    });
    batchTimings.push(performance.now() - batchStart);
  }

  engineA.destroy();
  engineB.destroy();

  return {
    commandCount,
    samples,
    individual: summarize(individualTimings),
    batch: summarize(batchTimings),
  };
}

export function benchmarkHistory(checkpointCount, undoSamples) {
  const schema = {};
  for (let i = 0; i < 50; i += 1) {
    schema[`in_${i}`] = { value: i };
    schema[`out_${i}`] = { rule: `in_${i} * 2` };
  }

  // Dedicated warmup run so JIT compilation does not pollute heap or checkpoint timings
  const warmupEngine = new WtEngine();
  warmupEngine.compile(schema);
  const warmupHistory = new EngineHistory(warmupEngine, { maxDepth: 25 });
  warmupHistory.attach();
  for (let i = 0; i < 20; i += 1) {
    warmupEngine.dispatch({
      type: CommandType.SetValue,
      path: `in_${i % 50}`,
      payload: i + 500,
      origin: CommandOrigin.User,
    });
  }
  for (let i = 0; i < 20; i += 1) {
    warmupHistory.undo();
  }
  warmupHistory.detach();
  warmupEngine.destroy();

  const engine = new WtEngine();
  engine.compile(schema);
  const history = new EngineHistory(engine, { maxDepth: checkpointCount });
  history.attach();

  maybeGc();
  const heapBefore = process.memoryUsage().heapUsed;
  const checkpointTimings = [];
  for (let i = 0; i < checkpointCount; i += 1) {
    const start = performance.now();
    engine.dispatch({
      type: CommandType.SetValue,
      path: `in_${i % 50}`,
      payload: i + 1000,
      origin: CommandOrigin.User,
    });
    checkpointTimings.push(performance.now() - start);
  }
  const heapAfter = process.memoryUsage().heapUsed;

  const undoTimings = [];
  const actualUndos = Math.min(checkpointCount, undoSamples);
  for (let i = 0; i < actualUndos; i += 1) {
    const start = performance.now();
    history.undo();
    undoTimings.push(performance.now() - start);
  }

  history.detach();
  engine.destroy();

  return {
    checkpointCount,
    heapDelta: heapAfter - heapBefore,
    checkpoint: summarize(checkpointTimings),
    undo: summarize(undoTimings),
  };
}

export function benchmarkVisibilityAndPreview(ruleCount, samples) {
  const schema = {};
  for (let i = 0; i < ruleCount; i += 1) {
    schema[`flag_${i}`] = { value: true };
    schema[`field_${i}`] = {
      value: i,
      visibility: {
        rule: `flag_${i} == true`,
        onHide: HiddenValueBehavior.Preserve,
      },
    };
  }

  maybeGc();
  const heapBefore = process.memoryUsage().heapUsed;
  const engine = new WtEngine();
  const compileStart = performance.now();
  engine.compile(schema);
  const compileMs = performance.now() - compileStart;
  const heapAfter = process.memoryUsage().heapUsed;

  // Warmup
  for (let i = 0; i < 20; i += 1) {
    const idx = i % ruleCount;
    engine.preview([
      {
        type: CommandType.SetValue,
        path: `flag_${idx}`,
        payload: false,
        origin: CommandOrigin.User,
      },
    ]);
    engine.dispatch({
      type: CommandType.SetValue,
      path: `flag_${idx}`,
      payload: i % 2 === 0,
      origin: CommandOrigin.User,
    });
  }

  const dispatchTimings = [];
  const previewTimings = [];
  let flippedCount = 0;

  for (let i = 0; i < samples; i += 1) {
    const idx = i % ruleCount;
    const current = engine.getBlackboard().get(`flag_${idx}`);
    const nextValue = !(current && current.kind === 'value' && current.value === true);

    const previewStart = performance.now();
    const previewCs = engine.preview([
      {
        type: CommandType.SetValue,
        path: `flag_${idx}`,
        payload: nextValue,
        origin: CommandOrigin.User,
      },
    ]);
    previewTimings.push(performance.now() - previewStart);
    flippedCount = Object.keys(previewCs.visibilityChanges).length;

    const dispatchStart = performance.now();
    const dispatchCs = engine.dispatch({
      type: CommandType.SetValue,
      path: `flag_${idx}`,
      payload: nextValue,
      origin: CommandOrigin.User,
    });
    dispatchTimings.push(performance.now() - dispatchStart);
    if (Object.keys(dispatchCs.visibilityChanges).length !== flippedCount) {
      throw new Error('Visibility flip count mismatch between preview and dispatch');
    }
  }

  engine.destroy();
  return {
    ruleCount,
    compileMs,
    heapDelta: heapAfter - heapBefore,
    flippedCount,
    dispatch: summarize(dispatchTimings),
    preview: summarize(previewTimings),
  };
}
