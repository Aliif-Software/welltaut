import {
  AstNodeType,
  ErrorCode,
  FieldMetadataKey,
  SchemaLintCode,
  ValidationRuleName,
} from '../constants';
import { DependencyGraph, extractDependencies, visitCalls } from '../graph/dependency-graph';
import type { ASTNode } from '../parser/ast';
import type { Parser } from '../parser/parser';
import { isBuiltinEvaluator } from './builtins';
import { findWildcardTemplateField } from './collection-template';
import {
  isHiddenValueBehavior,
  isPlainRecord,
  isPrecisionMode,
  isValidEngineValue,
  isValidationRule,
} from './field-guards';
import {
  FunctionName,
  type IFunctionRegistryView,
  type PatchMetadataPayload,
  type WtField,
  type WtSchema,
} from './model';
import {
  hasForbiddenProtoSegment,
  indexedArrayBase,
  isValidDeclarationPath,
  itemPrefixForPath,
  nestingDepth,
  normalizeToWildcard,
  columnKeys,
  WildcardColumns,
  addColumnPath,
  ROW_WILDCARD,
  rowScopeForPath,
  rowSegments,
  templateRows,
  trailingCollection,
  type TemplateRow,
  type RowSegment,
} from './path';
import { PatternReason, type PatternProblem } from './pattern-limits';
import { checkPattern } from './pattern-parser';
import type { CompiledField } from './visibility-runtime';

const PARENT_DEPENDENCY = /^\$parent([2-9]|[1-9]\d+)?\.(.+)$/;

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

export function bindPositions(
  deps: readonly string[],
  indices: readonly RowSegment[],
): PositionBinding[] {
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
  const parent = PARENT_DEPENDENCY.exec(dep);
  if (dep === '$index' || dep === '$item.index' || parent?.[2] === 'index') {
    const level = parent ? Number(parent[1] ?? 1) : 0;
    if (nestingDepth(path) <= level) return `Row index "${dep}" is out of scope at "${path}".`;
  } else if (parent && nestingDepth(path) === 0) {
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
export function indexedDependencySource(
  path: string,
  schema: Readonly<WtSchema>,
): string | undefined {
  const bracket = path.indexOf('[');
  if (bracket < 0 || path.includes(ROW_WILDCARD) || Object.hasOwn(schema, path)) return undefined;
  return indexedArrayBase(path) ?? path.slice(0, bracket);
}

/** A concrete collection declaration may start below an implicit parent, e.g. orders[0].items. */
function declaredField(path: string, schema: Readonly<WtSchema>): WtField | undefined {
  if (Object.hasOwn(schema, path)) return schema[path];
  return findWildcardTemplateField(schema, path, () => true, true);
}

function resolvesDependency(dep: string, schema: Readonly<WtSchema>): boolean {
  if (Object.hasOwn(schema, dep)) return true;
  if (dep.includes('[') === false) return false;
  const base = indexedArrayBase(dep);
  if (base !== undefined) {
    const field = declaredField(base, schema);
    if (field && !field.group && !field.collection) return true;
  }
  const collection = trailingCollection(dep);
  if (collection !== undefined) return declaredField(collection, schema)?.collection !== undefined;
  return declaredField(dep, schema) !== undefined;
}

export interface SchemaDiagnostic {
  readonly reason?: 'positionScope' | 'positionCollision' | 'options' | PatternProblem;
  readonly offset?: number;
  readonly code: SchemaLintCode;
  readonly error: ErrorCode;
  readonly path: string;
  readonly message: string;
}

type Report = (diagnostic: SchemaDiagnostic) => void;

// Projected nodes contribute cycle edges. Their declarations already reported errors.
const ignoreProjectedDiagnostic: Report = () => {};

const expressionKinds = {
  [FieldMetadataKey.Rule]: ['Rule', SchemaLintCode.EmptyRule, SchemaLintCode.InvalidRuleSyntax],
  [FieldMetadataKey.Visibility]: [
    'Visibility rule',
    SchemaLintCode.EmptyVisibility,
    SchemaLintCode.InvalidVisibilitySyntax,
  ],
  [FieldMetadataKey.Validations]: [
    'Validation rule',
    SchemaLintCode.EmptyValidation,
    SchemaLintCode.InvalidValidationSyntax,
  ],
} as const;

export interface AnalyzedExpression {
  readonly node: ASTNode;
  readonly rawDependencies: string[];
  readonly dependencies: string[];
}

export interface AnalyzedField {
  readonly field: WtField;
  readonly rule?: AnalyzedExpression;
  readonly visibility?: AnalyzedExpression;
  readonly validations?: (AnalyzedExpression | undefined)[];
}

export interface SchemaAnalysis {
  readonly positionBindings: boolean;
  readonly fields: ReadonlyMap<string, AnalyzedField>;
  /** Graphs containing symbolic template nodes cannot be installed into the live engine. */
  readonly graph: DependencyGraph | undefined;
}

/** Visit every call, including dead branches, without evaluating an argument or callback. */
export function checkPatternLiterals(
  ast: ASTNode,
  path: string,
  registry: Pick<IFunctionRegistryView, 'get'>,
  report: Report,
): void {
  visitCalls(ast, ({ callee, args }) => {
    const pattern = args[1];
    if (
      pattern?.type !== AstNodeType.Literal ||
      typeof pattern.value !== 'string' ||
      !isBuiltinEvaluator(FunctionName.Match, registry.get(callee)?.evaluate)
    )
      return;
    const result = checkPattern(pattern.value);
    if (result.ok) return;
    const { reason, offset } = result;
    report({
      path,
      reason,
      offset,
      code:
        reason === PatternReason.Syntax || reason === PatternReason.Unsupported
          ? SchemaLintCode.PatternInvalid
          : SchemaLintCode.PatternLimit,
      error: ErrorCode.CompileInvalidSyntax,
      message: `Invalid MATCH pattern at "${path}" (${reason}, offset ${offset}).`,
    });
  });
}

function parseExpression(
  parser: Parser,
  kind: keyof typeof expressionKinds,
  expression: string,
  path: string,
  report: Report,
  registry: IFunctionRegistryView,
): AnalyzedExpression | undefined {
  const [label, empty, invalid] = expressionKinds[kind];
  const trimmed = typeof expression === 'string' ? expression.trim() : '';
  if (trimmed === '') {
    report({
      path,
      code: empty,
      error: ErrorCode.CompileInvalidSyntax,
      message: `Empty ${label.toLowerCase()} at path "${path}"`,
    });
    return undefined;
  }
  if (
    kind === FieldMetadataKey.Validations &&
    (trimmed === ValidationRuleName.Required ||
      trimmed === ValidationRuleName.RequiredTrue ||
      trimmed === ValidationRuleName.Email)
  ) {
    return undefined;
  }
  const parsed = parser.parse(expression);
  if (parsed.ok === false) {
    report({
      path,
      code: invalid,
      error: ErrorCode.CompileInvalidSyntax,
      message: `Invalid ${label.toLowerCase()} at "${path}": ${parsed.error.message}`,
    });
    return undefined;
  }
  if (expression.includes('(')) checkPatternLiterals(parsed.node, path, registry, report);
  return { node: parsed.node, rawDependencies: extractDependencies(parsed.node), dependencies: [] };
}

function checkDeclaration(
  key: string,
  path: string,
  field: WtField,
  inItemSchema: boolean,
  report: Report,
): void {
  const invalid = (code: SchemaLintCode, message: string) =>
    report({ code, error: ErrorCode.CompileInvalidMetadata, path, message });
  if (hasForbiddenProtoSegment(key)) {
    invalid(
      SchemaLintCode.ForbiddenProtoSegment,
      `Forbidden prototype key in field path "${path}"`,
    );
  } else if (isValidDeclarationPath(key, inItemSchema) === false) {
    invalid(SchemaLintCode.InvalidPath, `Invalid field path "${path}"`);
  }
  if (field.collection !== undefined && isPlainRecord(field.collection?.itemSchema) === false) {
    invalid(SchemaLintCode.InvalidCollectionField, `Missing or invalid item schema at "${path}"`);
  }
  if (field.group !== undefined && typeof field.group !== 'boolean') {
    invalid(SchemaLintCode.InvalidGroupField, `Invalid group flag at "${path}"`);
  }
  if (field.value !== undefined && isValidEngineValue(field.value) === false) {
    invalid(SchemaLintCode.InvalidDefaultValue, `Invalid default value at "${path}"`);
  }
  if (field.precision !== undefined && isPrecisionMode(field.precision) === false) {
    invalid(SchemaLintCode.InvalidPrecision, `Invalid precision mode at "${path}"`);
  }
  if (
    field.visibility !== undefined &&
    (isPlainRecord(field.visibility) === false ||
      isHiddenValueBehavior(field.visibility.onHide) === false)
  ) {
    invalid(
      SchemaLintCode.InvalidVisibilityBehavior,
      `Invalid visibility onHide behavior at "${path}"`,
    );
  }
  if (field.value === undefined && field.rule === undefined) return;
  if (field.group === true) {
    invalid(
      SchemaLintCode.InvalidGroupField,
      `Group field at "${path}" cannot define "value" or "rule"`,
    );
  } else if (field.collection) {
    invalid(
      SchemaLintCode.InvalidCollectionField,
      `Collection field at "${path}" cannot define "value" or "rule"`,
    );
  }
}

function parseValidations(
  field: WtField,
  path: string,
  parser: Parser,
  report: Report,
  registry: IFunctionRegistryView,
) {
  const entries = field.validations;
  if (entries === undefined) return undefined;
  const invalid = () =>
    report({
      path,
      code: SchemaLintCode.InvalidFieldMetadata,
      error: ErrorCode.CompileInvalidMetadata,
      message: `Invalid validation metadata at "${path}"`,
    });
  if (Array.isArray(entries) === false) {
    invalid();
    return undefined;
  }
  return Array.from(entries, (entry) => {
    if (isValidationRule(entry) === false) {
      invalid();
      return undefined;
    }
    return parseExpression(
      parser,
      FieldMetadataKey.Validations,
      entry.rule,
      path,
      report,
      registry,
    );
  });
}

/**
 * Collect every declaration first, including templates. Reusing an item schema is legal across
 * siblings, but a reference back to an ancestor would never finish expanding.
 */
export function collectFields(
  schema: WtSchema,
  parser: Parser,
  report: Report,
  registry: IFunctionRegistryView,
): Map<string, AnalyzedField> {
  const fields = new Map<string, AnalyzedField>();
  const ancestors = new Set<WtSchema>();
  const visit = (current: WtSchema, prefix: string): void => {
    ancestors.add(current);
    for (const [key, field] of Object.entries(current)) {
      const path = prefix + key;
      if (isPlainRecord(field) === false) {
        report({
          path,
          code: SchemaLintCode.InvalidFieldMetadata,
          error: ErrorCode.CompileInvalidMetadata,
          message: `Invalid field declaration at "${path}"`,
        });
        continue;
      }
      checkDeclaration(key, path, field, prefix !== '', report);
      const rule =
        field.rule === undefined
          ? undefined
          : parseExpression(parser, FieldMetadataKey.Rule, field.rule, path, report, registry);
      const visibility = isPlainRecord(field.visibility)
        ? parseExpression(
            parser,
            FieldMetadataKey.Visibility,
            field.visibility.rule,
            path,
            report,
            registry,
          )
        : undefined;
      const validations = parseValidations(field, path, parser, report, registry);
      fields.set(path, {
        field,
        ...(rule ? { rule } : {}),
        ...(visibility ? { visibility } : {}),
        ...(validations ? { validations } : {}),
      });
      const items = field.collection?.itemSchema;
      if (items && isPlainRecord(items)) {
        if (ancestors.has(items)) {
          report({
            code: SchemaLintCode.InvalidCollectionField,
            error: ErrorCode.CompileInvalidMetadata,
            path,
            message: `Circular collection schema reference at "${path}"`,
          });
        } else {
          visit(items, `${path}[*].`);
        }
      }
    }
    ancestors.delete(current);
  };
  visit(schema, '');
  return fields;
}

function positionTarget(dep: string, path: string, owner: TemplateRow): string {
  return dep === POSITION ? POSITION : `${path.slice(0, owner.end)}.position`;
}

function checkPosition(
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
 * The declaration-level collision index includes dormant templates as well as live readers. Runtime
 * PositionReaders alone cannot detect a collision before a child row materializes.
 */
export class PositionDeclarations {
  private nextOrder = 0;
  private readonly byDeclaration = new Map<
    string,
    PositionSources & { templates?: PositionSources }
  >();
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
      if (bindings)
        for (const { name, owner } of bindings) this.add(declaration, path, name, owner);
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

function resolveExpression(
  path: string,
  kind: keyof typeof expressionKinds,
  expression: AnalyzedExpression,
  schema: Readonly<WtSchema>,
  allowUnresolved: boolean,
  report: Report,
  positionOverrides: ReadonlySet<string> | undefined,
  bindings?: TemplateBindings,
): void {
  const rows = templateRows(path);
  const prefix = itemPrefixForPath(path, rows);
  const validation = kind === FieldMetadataKey.Validations;
  const projected = bindings && Object.hasOwn(schema, path) === false;
  for (const dep of expression.rawDependencies) {
    if (positionOverrides && dep.startsWith('$')) {
      const level = positionLevel(dep);
      if (level !== undefined) {
        checkPosition(dep, level, path, rows, schema, positionOverrides, report);
        continue;
      }
    }
    const scopeError = scopedBindingError(dep, path);
    if (scopeError !== undefined) {
      report({
        code: SchemaLintCode.UndefinedDependency,
        error: ErrorCode.CompileUndefinedIdentifier,
        path,
        message: scopeError,
      });
      continue;
    }
    if (isRuntimeScopedBinding(dep)) continue;
    if (
      validation &&
      (dep === 'value' || indexedArrayBase(dep) === 'value') &&
      bindsValidationValue(path, schema)
    )
      continue;
    const resolved = canonicalizeSingleDependency(
      path,
      dep,
      rows,
      prefix,
      schema,
      projected ? hasTemplateField : Object.hasOwn,
    );
    // A bare validation name may be registered after compile. Compound expressions must bind.
    const named = validation && expression.node.type === AstNodeType.Identifier;
    if (
      allowUnresolved === false &&
      named === false &&
      resolvesDependency(resolved, schema) === false
    ) {
      report({
        code: SchemaLintCode.UndefinedDependency,
        error: ErrorCode.CompileUndefinedIdentifier,
        path,
        message: `${expressionKinds[kind][0]} at "${path}" references undefined identifier "${dep}"`,
      });
    }
    expression.dependencies.push(resolved);
    if (bindings && dep.includes(ROW_WILDCARD) && dep.endsWith(ROW_WILDCARD) === false) {
      // Wildcards inherited from the current row are local bindings. Only an explicit
      // collection read can reach other rows' overrides.
      const suffix = PARENT_DEPENDENCY.exec(dep)?.[2] ?? dep;
      if (resolved.indexOf(ROW_WILDCARD) >= resolved.length - suffix.length) {
        expandOverrides(resolved, bindings);
      }
    }
    const source =
      indexedDependencySource(resolved, schema) ??
      (resolved.includes(ROW_WILDCARD) && dep.includes(ROW_WILDCARD) === false
        ? indexedArrayBase(resolved)
        : undefined);
    if (source !== undefined) expression.dependencies.push(source);
  }
}

interface TemplateBindings {
  readonly indices: Map<string, Set<number>>;
  readonly extra: string[];
}

function collectOverrideIndices(schema: WtSchema): Map<string, Set<number>> {
  const overrides = new Map<string, Set<number>>();
  for (const [path, field] of Object.entries(schema)) {
    if (!field?.rule && !field?.visibility && !field?.collection) continue;
    for (const row of rowSegments(path)) {
      const indices = overrides.get(row.collectionPath) ?? new Set<number>();
      indices.add(row.index);
      overrides.set(row.collectionPath, indices);
    }
  }
  return overrides;
}

function hasTemplateField(schema: Readonly<WtSchema>, key: string): boolean {
  return declaredField(key, schema) !== undefined;
}

// A root aggregate also reads template fields that have yet to materialize next to
// concrete overrides. Only rows with outgoing edges can add a cycle.
function expandOverrides(pattern: string, bindings: TemplateBindings): void {
  const start = pattern.indexOf(ROW_WILDCARD);
  if (start < 0) return;
  const root = pattern.slice(0, start);
  const indices = bindings.indices.get(root);
  if (indices === undefined) return;
  const tail = pattern.slice(start + ROW_WILDCARD.length);
  for (const index of indices) {
    const instance = `${root}[${index}]${tail}`;
    bindings.extra.push(instance);
    expandOverrides(instance, bindings);
  }
}

/** Resolve only referenced template rules, retaining the caller's concrete row indices. */
function templateSource(
  dep: string,
  fields: ReadonlyMap<string, AnalyzedField>,
): AnalyzedField | undefined {
  for (const row of templateRows(dep).reverse()) {
    if (fields.has(row.collectionPath) === false) continue;
    const tail = normalizeToWildcard(dep.slice(row.end + 1));
    return fields.get(`${row.collectionPath}[*].${tail}`);
  }
  return undefined;
}

/**
 * Compile throws from report on the first diagnostic. Lint collects them all. Validation references
 * affect invalidation, never calculation or visibility order.
 */
export function analyzeSchema(
  schema: WtSchema,
  parser: Parser,
  allowUnresolved: boolean,
  report: Report,
  registry: IFunctionRegistryView,
  positionBindings = false,
): SchemaAnalysis {
  if (typeof positionBindings !== 'boolean')
    report({
      code: SchemaLintCode.InvalidFieldMetadata,
      error: ErrorCode.CompileInvalidMetadata,
      path: '',
      reason: 'options',
      message: 'positionBindings must be a boolean.',
    });
  const fields = collectFields(schema, parser, report, registry);
  let declarations = schema;
  for (const [path, { field }] of fields) {
    if (path.includes(ROW_WILDCARD) === false) continue;
    if (declarations === schema) declarations = { ...schema };
    declarations[path] = field;
  }

  // An ancestor reference in a template must also reject a concrete override
  // at a slot that has no child rows yet.
  const positionOverrides = positionBindings ? new Set<string>() : undefined;
  if (positionOverrides) {
    for (const path of fields.keys()) {
      if (!path.endsWith('.position')) continue;
      for (const pattern of columnKeys(path)) positionOverrides.add(pattern);
    }
  }

  const graph = new DependencyGraph();
  const overrides = declarations === schema ? undefined : collectOverrideIndices(schema);
  const pending = new Set<string>();
  const columns = new WildcardColumns();
  if (overrides === undefined) {
    for (const path of Object.keys(schema)) {
      for (const key of columnKeys(path)) addColumnPath(columns, key, path);
    }
  }

  const register = (
    path: string,
    { rule, visibility, validations }: AnalyzedField,
    reportIssue: Report,
  ) => {
    const bindings: TemplateBindings | undefined =
      overrides && (rule || visibility) ? { indices: overrides, extra: [] } : undefined;
    if (rule)
      resolveExpression(
        path,
        FieldMetadataKey.Rule,
        rule,
        declarations,
        allowUnresolved,
        reportIssue,
        positionOverrides,
        bindings,
      );
    if (visibility)
      resolveExpression(
        path,
        FieldMetadataKey.Visibility,
        visibility,
        declarations,
        allowUnresolved,
        reportIssue,
        positionOverrides,
        bindings,
      );
    if (validations) {
      for (const validation of validations) {
        if (validation)
          resolveExpression(
            path,
            FieldMetadataKey.Validations,
            validation,
            declarations,
            allowUnresolved,
            reportIssue,
            positionOverrides,
          );
      }
    }
    const dependencies =
      rule && visibility
        ? rule.dependencies.concat(visibility.dependencies)
        : (rule?.dependencies ?? visibility?.dependencies);
    if (!dependencies?.length) return;
    const edges = bindings?.extra.length ? dependencies.concat(bindings.extra) : dependencies;
    graph.register(path, edges);
    if (bindings) {
      for (const dep of edges) {
        if (dep.includes('[') && fields.has(dep) === false) pending.add(dep);
      }
    } else if (columns.size > 0) {
      graph.wireWildcardEdgesForTarget(path, columns);
    }
  };
  for (const [path, field] of fields) register(path, field, report);
  // Set iteration visits newly referenced siblings once, including cyclic references.
  for (const dep of pending) {
    const source = templateSource(dep, fields);
    if (source?.rule || source?.visibility) {
      register(
        dep,
        {
          field: source.field,
          ...(source.rule ? { rule: { ...source.rule, dependencies: [] } } : {}),
          ...(source.visibility ? { visibility: { ...source.visibility, dependencies: [] } } : {}),
        },
        ignoreProjectedDiagnostic,
      );
    }
  }

  for (const cycle of graph.detectCycles()) {
    report({
      code: SchemaLintCode.CycleDetected,
      error: ErrorCode.CompileCycleDetected,
      path: cycle[0] ?? '',
      message: `Cycles detected: ${cycle.join(' -> ')}`,
    });
  }
  return { fields, positionBindings, graph: declarations === schema ? graph : undefined };
}
