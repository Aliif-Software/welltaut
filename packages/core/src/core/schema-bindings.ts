import { ErrorCode, SchemaLintCode } from '../constants';
import { extractDependencies } from '../graph/dependency-graph';
import type { Parser } from '../parser/parser';
import { findWildcardTemplateField } from './collection-template';
import { type PatchMetadataPayload, type WtField, type WtSchema } from './model';
import {
  indexedArrayBase,
  nestingDepth,
  columnKeys,
  ROW_WILDCARD,
  rowScopeForPath,
  templateRows,
  trailingCollection,
  type TemplateRow,
  type RowSegment,
} from './path';
import { type PatternProblem } from './pattern-limits';
import type { CompiledField } from './visibility-runtime';

export const PARENT_DEPENDENCY = /^\$parent([2-9]|[1-9]\d+)?\.(.+)$/;

const POSITION = '$position';
const POSITION_ALIAS = /^\$parent(\d*)\.position$/;

export function positionLevel(dep: string): number | undefined {
  if (dep === POSITION) return 0;
  if (dep === '$item.position') return -1;
  const match = POSITION_ALIAS.exec(dep);
  if (!match) return undefined;
  const level = match[1];
  if (!level) return 1;
  return level === '1' || level.startsWith('0') ? -1 : Number(level);
}

export interface PositionBinding {
  readonly name: string;
  readonly owner: RowSegment;
}

export function bindPositions(deps: readonly string[], indices: readonly RowSegment[]): PositionBinding[] {
  const positions: PositionBinding[] = [];
  for (const name of deps) {
    const level = positionLevel(name);
    if (level === undefined) continue;
    const owner = indices[indices.length - 1 - level];
    if (owner) positions.push({ name, owner });
  }
  return positions;
}

/** Scope checks also apply to patches and schemas that allow late-bound dependencies. */
export function scopedBindingError(dep: string, path: string): string | undefined {
  if (dep.startsWith('$') === false) return undefined;
  if (/^\$parent(?:0\d*|1)\./.test(dep)) {
    return `Invalid parent alias "${dep}" at "${path}". Use $parent, $parent2 or higher.`;
  }
  if (dep === '$item' || dep.startsWith('$item[') || (dep.startsWith('$item.') && dep !== '$item.index'))
    return `Iterator reference "${dep}" is out of scope at "${path}".`;
  const parent = PARENT_DEPENDENCY.exec(dep);
  if (dep === '$index' || dep === '$item.index' || parent?.[2] === 'index') {
    const level = parent ? Number(parent[1] ?? 1) : 0;
    if (nestingDepth(path) <= level) return `Row index "${dep}" is out of scope at "${path}".`;
  } else if (parent && nestingDepth(path) < Number(parent[1] ?? 1)) {
    return `Parent reference "${dep}" requires an enclosing collection row at "${path}".`;
  }
  return undefined;
}

/** True when `dep` is a runtime-only scoped binding rather than a schema field path. */
export function isRuntimeScopedBinding(dep: string, positionBindings = false): boolean {
  return (
    (positionBindings && positionLevel(dep) !== undefined) ||
    dep === '$index' ||
    dep === '$item' ||
    dep.startsWith('$item.') ||
    (dep.startsWith('$parent') && PARENT_DEPENDENCY.exec(dep)?.[2] === 'index')
  );
}

/** An explicit sibling or root field named value takes precedence over the validation alias. */
export function bindsValidationValue(path: string, schema: Readonly<WtSchema>): boolean {
  const row = path.includes('[') ? templateRows(path).at(-1) : undefined;
  if (row) {
    const sibling = `${path.slice(0, row.end)}.value`;
    if (Object.hasOwn(schema, sibling)) return path === sibling;
  }
  return path === 'value' || !Object.hasOwn(schema, 'value');
}

/** Resolve a single raw AST dependency relative to an owning concrete path. */
export function canonicalizeSingleDependency(
  path: string,
  dep: string,
  indices: readonly TemplateRow[],
  itemPrefix: string | undefined,
  schema?: Readonly<WtSchema>,
  hasField: (schema: Readonly<WtSchema>, key: string) => boolean = Object.hasOwn,
): string {
  const parentMatch = dep.match(PARENT_DEPENDENCY);
  if (parentMatch) {
    const level = parentMatch[1] ? Number(parentMatch[1]) : 1;
    const remainder = parentMatch[2] ?? '';
    const target = indices[indices.length - 1 - level];
    if (target) {
      return `${path.slice(0, target.end)}.${remainder}`;
    }
    return remainder;
  }
  if (dep.startsWith('$')) return dep;
  if (!itemPrefix) return dep;
  if (dep.includes('[')) {
    const bracketIdx = dep.indexOf('[');
    const baseName = dep.slice(0, bracketIdx);
    const siblingPath = `${itemPrefix}.${dep}`;
    const siblingBase = `${itemPrefix}.${baseName}`;
    if (schema && (hasField(schema, siblingPath) || hasField(schema, siblingBase))) {
      return siblingPath;
    }
    return dep;
  }
  const siblingPath = `${itemPrefix}.${dep}`;
  if (schema && !hasField(schema, siblingPath) && Object.hasOwn(schema, dep)) {
    return dep;
  }
  return siblingPath;
}

// The two lists have matching positions. Runtime aliases never become graph edges.
export interface ExpressionBindings {
  readonly names: readonly string[];
  readonly paths: readonly string[];
  readonly needsRowIndex: boolean;
  readonly positions?: readonly PositionBinding[];
}

export function bindExpression(
  path: string,
  dependencies: readonly string[],
  schema: Readonly<WtSchema>,
  scope = rowScopeForPath(path),
  preserveRowIndex = false,
  positionBindings = false,
): ExpressionBindings {
  const { indices, itemPrefix } = scope;
  const positions = positionBindings ? bindPositions(dependencies, indices) : undefined;
  const names =
    positions?.length || dependencies.some((dep) => isRuntimeScopedBinding(dep))
      ? dependencies.filter((dep) => !isRuntimeScopedBinding(dep, positionBindings))
      : dependencies;
  const paths =
    itemPrefix === undefined
      ? names
      : names.map((dep) => canonicalizeSingleDependency(path, dep, indices, itemPrefix, schema));
  const result = {
    names,
    paths,
    needsRowIndex: preserveRowIndex || names.length !== dependencies.length,
  };
  return positions?.length ? { ...result, positions } : result;
}

/** Find the field or collection that can invalidate an indexed path without its own schema entry. */
export function indexedDependencySource(path: string, schema: Readonly<WtSchema>): string | undefined {
  const bracket = path.indexOf('[');
  if (bracket < 0 || path.includes(ROW_WILDCARD) || Object.hasOwn(schema, path)) return undefined;
  return indexedArrayBase(path) ?? path.slice(0, bracket);
}

/** A concrete collection declaration may start below an implicit parent, e.g. orders[0].items. */
export function declaredField(path: string, schema: Readonly<WtSchema>): WtField | undefined {
  if (Object.hasOwn(schema, path)) return schema[path];
  return findWildcardTemplateField(schema, path, () => true, true);
}

export function resolvesDependency(dep: string, schema: Readonly<WtSchema>): boolean {
  if (Object.hasOwn(schema, dep)) return !schema[dep]?.group && !schema[dep]?.collection;
  if (dep.includes('[') === false) return false;
  const base = indexedArrayBase(dep);
  if (base !== undefined) {
    const field = declaredField(base, schema);
    if (field && !field.group && !field.collection) return true;
  }
  const collection = trailingCollection(dep);
  if (collection !== undefined) return declaredField(collection, schema)?.collection !== undefined;
  const target = declaredField(dep, schema);
  return target !== undefined && !target.group && !target.collection;
}

export interface SchemaDiagnostic {
  readonly reason?: 'positionScope' | 'positionCollision' | 'options' | PatternProblem;
  readonly offset?: number;
  readonly code: SchemaLintCode;
  readonly error: ErrorCode;
  readonly path: string;
  readonly message: string;
}

export type Report = (diagnostic: SchemaDiagnostic) => void;

function positionTarget(dep: string, path: string, owner: TemplateRow): string {
  return dep === POSITION ? POSITION : `${path.slice(0, owner.end)}.position`;
}

export function checkPosition(
  dep: string,
  level: number,
  path: string,
  rows: readonly TemplateRow[],
  schema: Readonly<WtSchema>,
  overrides: ReadonlySet<string> | undefined,
  report: Report,
): void {
  const row = rows[rows.length - 1 - level];
  const target = row && positionTarget(dep, path, row);
  if (target && !declaredField(target, schema) && !overrides?.has(target)) return;
  reportPositionError(dep, path, row !== undefined, report);
}

function reportPositionError(dep: string, path: string, inScope: boolean, report: Report): void {
  const reason = inScope ? 'positionCollision' : 'positionScope';
  report({
    code: SchemaLintCode.InvalidFieldMetadata,
    error: ErrorCode.CompileInvalidMetadata,
    path,
    reason,
    message: inScope
      ? `Position binding "${dep}" at "${path}" would shadow an existing field.`
      : `Position binding "${dep}" is out of scope at "${path}".`,
  });
}

interface PositionDeclarationReference {
  readonly order: number;
  readonly path: string;
  readonly dependency: string;
  readonly target: string;
}

interface PositionSources {
  readonly order: number;
  refs?: PositionDeclarationReference[];
}

/**
 * The declaration-level collision index includes dormant templates as well as live readers. Runtime PositionReaders
 * alone cannot detect a collision before a child row materializes.
 */
export class PositionDeclarations {
  private nextOrder = 0;
  private readonly byDeclaration = new Map<string, PositionSources & { templates?: PositionSources }>();
  private readonly byTarget = new Map<string, Set<PositionDeclarationReference>>();

  constructor(private readonly parser: Parser) {}

  clear(): void {
    this.nextOrder = 0;
    this.byDeclaration.clear();
    this.byTarget.clear();
  }

  orderOf(path: string): number | undefined {
    return this.byDeclaration.get(path)?.order;
  }

  remove(path: string, replacing: boolean): void {
    const declaration = this.byDeclaration.get(path);
    if (!declaration) return;
    this.unlink(declaration);
    if (replacing) return;
    if (declaration.templates) this.unlink(declaration.templates);
    this.byDeclaration.delete(path);
  }

  private unlink(source: PositionSources): void {
    if (!source.refs) return;
    for (const ref of source.refs) {
      const bucket = this.byTarget.get(ref.target);
      if (bucket?.delete(ref) && !bucket.size) this.byTarget.delete(ref.target);
    }
    source.refs.length = 0;
  }

  private add(source: PositionSources, path: string, dependency: string, owner: TemplateRow): void {
    const target = positionTarget(dependency, path, owner);
    const ref = { order: source.order, path, dependency, target };
    (source.refs ??= []).push(ref);
    let bucket = this.byTarget.get(target);
    if (!bucket) this.byTarget.set(target, (bucket = new Set()));
    bucket.add(ref);
  }

  private visitExpressions(
    field: PatchMetadataPayload,
    visit: (dependency: string, level: number) => void,
    previous?: WtField,
  ): void {
    const expression = (rule: string | undefined) => {
      if (!rule?.includes('$')) return;
      const parsed = this.parser.parse(rule);
      if (!parsed.ok) return; // Syntax diagnostics belong to the compiler/command validator.
      for (const dependency of extractDependencies(parsed.node)) {
        const level = positionLevel(dependency);
        if (level !== undefined) visit(dependency, level);
      }
    };
    if (field.rule !== previous?.rule) expression(field.rule);
    if (field.visibility?.rule !== previous?.visibility?.rule) expression(field.visibility?.rule);
    if (field.validations?.length) {
      const prior = previous?.validations && new Set(previous.validations.map(({ rule }) => rule));
      for (const { rule } of field.validations) {
        if (!prior?.has(rule)) expression(rule);
      }
    }
  }

  index(field: CompiledField, order?: number): void {
    const { path } = field;
    if (!field.field.collection && !path.includes('[')) return;
    // A field can become a reader long after it was declared. Keep the ordinal
    // even for empty fields so the first diagnostic matches schema traversal.
    let declaration = this.byDeclaration.get(path);
    if (!declaration) {
      declaration = { order: order ?? this.nextOrder++ };
      this.byDeclaration.set(path, declaration);
    }
    // Live readers already have compiler bindings.
    for (const bindings of [
      field.ruleBindings?.positions,
      field.visibilityBindings?.positions,
      field.validationPositions,
    ]) {
      if (bindings) for (const { name, owner } of bindings) this.add(declaration, path, name, owner);
    }

    // A metadata patch cannot change the item schema. Keep dormant readers
    // across replacements, ordered after their container's own expressions.
    if (!field.field.collection || declaration.templates) return;
    const templates = { order: this.nextOrder++ };
    declaration.templates = templates;
    const visit = (parent: string, items: WtSchema) => {
      for (const [name, child] of Object.entries(items)) {
        const current = `${parent}${ROW_WILDCARD}.${name}`;
        let rows: readonly TemplateRow[] | undefined;
        this.visitExpressions(child, (dependency, level) => {
          rows ??= templateRows(current);
          const owner = rows[rows.length - 1 - level];
          if (owner) this.add(templates, current, dependency, owner);
        });
        if (child.collection) visit(current, child.collection.itemSchema);
      }
    };
    visit(path, field.field.collection.itemSchema);
  }

  /** A new concrete declaration can shadow an exact reader or a wildcard template reference. */
  checkDeclaration(path: string, report: Report): void {
    if (path !== POSITION && !path.endsWith('.position')) return;
    let first: PositionDeclarationReference | undefined;
    for (const target of [path, ...columnKeys(path)]) {
      const bucket = this.byTarget.get(target);
      if (!bucket) continue;
      // Templates and concrete readers can be declared in either order.
      for (const ref of bucket) if (!first || ref.order < first.order) first = ref;
    }
    if (first) reportPositionError(first.dependency, first.path, true, report);
  }

  // A patch can only supply concrete expressions. Template overrides were
  // checked when they were declared.
  checkExpressions(
    path: string,
    field: PatchMetadataPayload,
    schema: Readonly<WtSchema>,
    report: Report,
    previous?: WtField,
  ): void {
    let rows: readonly TemplateRow[] | undefined;
    this.visitExpressions(
      field,
      (dependency, level) => {
        rows ??= templateRows(path);
        checkPosition(dependency, level, path, rows, schema, undefined, report);
      },
      previous,
    );
  }
}
