import type { UseWtEngineResult } from '../use-wt-engine';
import { useWtField } from '../use-wt-field';
import { WtCollection } from './wt-collection';
import { WtField } from './wt-field';
import type { WtFieldType } from './wt-field.types';
import { useWtEngineContext } from './wt-form';

export interface WtNodeLabels {
  readonly add: string;
  readonly remove: string;
}

export interface WtNodeProps {
  path: string;
  engine?: UseWtEngineResult;
  labels?: WtNodeLabels;
}

const DEFAULT_NODE_LABELS: WtNodeLabels = { add: 'Add', remove: 'Remove' };

/**
 * Recursive schema renderer. Reads the resolved authoring schema from the engine and renders objects, collections, and
 * leaf fields without duplicating schema knowledge in the page.
 */
export function WtNode({ path, engine: engineProp, labels }: WtNodeProps) {
  const engineCtx = useWtEngineContext();
  const rawEngine = engineProp ? engineProp.engine : engineCtx?.engine;
  const resolveUiField = engineProp ? engineProp.resolveUiField : engineCtx?.resolveUiField;
  const nodeLabels = labels ?? DEFAULT_NODE_LABELS;
  if (!rawEngine || !resolveUiField) {
    throw new Error(`WtNode at "${path}" requires an engine prop or an enclosing <WtForm>.`);
  }

  const { visible } = useWtField(rawEngine, path);
  const field = resolveUiField(path);
  if (!field || !visible) return null;

  const engineProps = engineProp ? { engine: engineProp } : {};

  if (field.collection) {
    const itemSchema = field.collection.itemSchema;
    return (
      <WtCollection {...engineProps} path={path}>
        {({ rows, resolveFieldPath, append, removeByKey }) => (
          <>
            <button type="button" onClick={() => append()}>
              {nodeLabels.add}
            </button>
            {rows.map((row, index) => (
              <div key={row.key}>
                {itemSchema && typeof itemSchema === 'object'
                  ? Object.keys(itemSchema.fields).map((key) => (
                      <WtNode
                        key={key}
                        {...engineProps}
                        path={resolveFieldPath(row.key, key)}
                        {...(labels ? { labels } : {})}
                      />
                    ))
                  : null}
                <button
                  type="button"
                  {...(labels ? {} : { 'aria-label': `${nodeLabels.remove} ${path} ${index + 1}` })}
                  onClick={() => removeByKey(row.key)}
                >
                  {nodeLabels.remove}
                </button>
              </div>
            ))}
          </>
        )}
      </WtCollection>
    );
  }

  if (field.fields) {
    return (
      <>
        {Object.keys(field.fields).map((key) => (
          <WtNode key={key} {...engineProps} path={`${path}.${key}`} {...(labels ? { labels } : {})} />
        ))}
      </>
    );
  }

  return <WtField {...engineProps} path={path} type={field.type as WtFieldType} />;
}
