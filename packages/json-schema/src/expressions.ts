import {
  ArityKind,
  AstNodeType,
  ErrorCode,
  FieldMetadataKey,
  FunctionName,
  FunctionRegistry,
  Parser,
  SchemaLintCode,
  ValidationRuleName,
  checkPattern,
  extractDependencies,
  lintSchema,
  type ASTNode,
  type WtField,
  type WtSchema,
} from '@welltaut/core';

import { extension } from './extensions';
import type { Node, Use } from './graph';
import { child, fail, root, type Site } from './issue';

const { Rule, Validations, Visibility } = FieldMetadataKey;
const names = new Set<string>([
  ValidationRuleName.Required,
  ValidationRuleName.RequiredTrue,
  ValidationRuleName.Email,
]);
const predicates = new Set<string>([
  FunctionName.Any,
  FunctionName.All,
  FunctionName.Contains,
  FunctionName.IsNull,
  FunctionName.Match,
]);
const iterators = new Set<string>([
  FunctionName.Any,
  FunctionName.All,
  FunctionName.SumIf,
  FunctionName.CountIf,
]);

interface Expression {
  source: string;
  site: Site;
  validation?: boolean;
  visibility?: boolean;
}

function expressions(field: WtField, site: Site): Expression[] {
  const at = child(site, extension);
  const entries: Expression[] = [];
  if (field.rule) entries.push({ source: field.rule, site: child(at, Rule) });
  field.validations?.forEach(({ rule }, i) => {
    if (!names.has(rule.trim()))
      entries.push({
        source: rule,
        site: child(child(child(at, Validations), i), Rule),
        validation: true,
      });
  });
  if (field.visibility)
    entries.push({
      source: field.visibility.rule,
      site: child(child(at, Visibility), Rule),
      visibility: true,
    });
  return entries;
}

function calls(node: ASTNode, site: Site, registry: FunctionRegistry, bound = false) {
  const inspect = (child: ASTNode) => calls(child, site, registry, bound);
  switch (node.type) {
    case AstNodeType.Identifier:
      if (node.name === '$item' && !bound) fail('expression', Rule, site);
      break;
    case AstNodeType.CallExpression: {
      const arity = registry.get(node.callee)?.arity;
      const count = node.args.length;
      if (
        !arity ||
        (arity.kind === ArityKind.Exact
          ? count !== arity.count
          : count < arity.min || (arity.kind === ArityKind.Range && count > arity.max))
      )
        fail('expression', Rule, site);
      const pattern = node.args[1];
      if (
        node.callee === FunctionName.Match &&
        pattern?.type === AstNodeType.Literal &&
        typeof pattern.value === 'string'
      ) {
        const result = checkPattern(pattern.value);
        if (!result.ok)
          fail(
            result.reason === 'syntax' || result.reason === 'unsupported' ? 'expression' : 'limit',
            Rule,
            site,
          );
      }
      node.args.forEach((arg, i) =>
        calls(arg, site, registry, bound || (i > 0 && iterators.has(node.callee))),
      );
      break;
    }
    case AstNodeType.UnaryExpression:
      inspect(node.argument);
      break;
    case AstNodeType.BinaryExpression:
      inspect(node.left);
      inspect(node.right);
      break;
    case AstNodeType.ConditionalExpression:
      inspect(node.test);
      inspect(node.consequent);
      inspect(node.alternate);
      break;
    case AstNodeType.MemberExpression:
      if (node.object.type === AstNodeType.Identifier && node.object.name === '$item') {
        // Core's iterator values are primitives or arrays. The index alias
        // is resolved separately by the declaration's own row scope.
        if (node.property !== 'index') fail('expression', Rule, site);
        break;
      }
      inspect(node.object);
      break;
    case AstNodeType.IndexExpression:
    case AstNodeType.WildcardExpression:
      inspect(node.object);
      break;
  }
}

// Core leaves bare validator names open for application registration. This profile
// has no such registry. A bare read must resolve to an actual boolean field.
function predicate(
  ast: ASTNode,
  path: string,
  paths: ReadonlyMap<string, Use>,
  self: Node,
): boolean {
  const test = (arg: ASTNode) => predicate(arg, path, paths, self);
  switch (ast.type) {
    case AstNodeType.Literal:
      return typeof ast.value === 'boolean';
    case AstNodeType.UnaryExpression:
      return ast.operator === '!';
    case AstNodeType.BinaryExpression:
      return !['+', '-', '*', '/'].includes(ast.operator);
    case AstNodeType.ConditionalExpression:
      return test(ast.consequent) && test(ast.alternate);
    case AstNodeType.CallExpression:
      if (ast.callee === FunctionName.If) return ast.args.slice(1).every(test);
      if (ast.callee === FunctionName.Coalesce) return ast.args.every(test);
      return predicates.has(ast.callee);
    default: {
      const [name] = extractDependencies(ast);
      if (!name || name.includes('[*]')) return false;
      const key = name.replace(/\[\d+\]/g, '[*]');
      const parent = /^\$parent(\d*)\.(.+)$/.exec(key);
      const scopes = path.split('[*].');
      scopes.pop();
      if (parent) {
        const level = Number(parent[1] || 1);
        const owner = scopes.slice(0, Math.max(0, scopes.length - level));
        return paths.get([...owner, parent[2]].join('[*].'))?.node.kind === 'boolean';
      }
      const local = scopes.length ? paths.get([...scopes, key].join('[*].')) : undefined;
      const field =
        local?.node ?? paths.get(key)?.node ?? (key === FieldMetadataKey.Value ? self : undefined);
      return field?.kind === 'boolean';
    }
  }
}

export function analyze(schema: WtSchema, paths: ReadonlyMap<string, Use>) {
  const parser = new Parser();
  const registry = FunctionRegistry.createWithBuiltins();
  const parsed = new Map<string, ASTNode>();
  function parse({ source, site }: Expression) {
    const prior = parsed.get(source);
    if (prior) return prior;
    const ast = parser.parse(source);
    if (!ast.ok)
      fail(ast.error.code === ErrorCode.ParseMaxDepthExceeded ? 'limit' : 'expression', Rule, site);
    calls(ast.node, site, registry);
    parsed.set(source, ast.node);
    return ast.node;
  }
  for (const [path, { node, site }] of paths) {
    if (!node.field) continue;
    for (const entry of expressions(node.field, site)) {
      const ast = parse(entry);
      if ((entry.validation || entry.visibility) && !predicate(ast, path, paths, node))
        fail('expression', Rule, entry.site);
    }
  }

  // lintSchema uses the same strict declaration and dependency analysis as
  // engine.compile. Running an engine here would also evaluate user formulas.
  const result = lintSchema(schema, { registry, allowUnresolvedDependencies: false });
  const problem = result.issues.find((issue) => issue.severity === 'error');
  if (!problem) return;
  const owner = paths.get(problem.path ?? '');
  if (!owner?.node.field) fail('expression', Rule, owner?.site ?? root);
  const entries = expressions(owner.node.field, owner.site);
  // Core reports a field path. Disambiguate multiple rules on that field
  // without rerunning whole-schema analysis for each validation.
  const found = entries.find((entry) => {
    if (problem.message.startsWith('Visibility')) return entry.visibility;
    if (problem.message.startsWith('Validation'))
      return (
        entry.validation &&
        extractDependencies(parse(entry)).some((dep) => problem.message.endsWith('"' + dep + '"'))
      );
    if (problem.code === SchemaLintCode.UndefinedDependency)
      return extractDependencies(parse(entry)).some((dep) =>
        problem.message.includes('"' + dep + '"'),
      );
    return !entry.validation;
  });
  fail(
    problem.code === SchemaLintCode.PatternLimit ? 'limit' : 'expression',
    Rule,
    found?.site ?? entries[0]?.site ?? owner.site,
  );
}
