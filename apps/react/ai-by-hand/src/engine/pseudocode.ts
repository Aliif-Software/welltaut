import { AstNodeType, FunctionName, Evaluator, Parser, type ASTNode, type EngineValue, type WtEngine } from 'welltaut';

export type Instruction = { action: string; code: string; value: string };

export function purpose(field: string, rule: string) {
  if (/^(?:[ab]_)?score_/.test(field))
    return 'Measure how closely the query matches the key. Divide their dot product by √2 because each vector has two entries.';
  if (/^(?:[ab]_)?mask_/.test(field))
    return rule.includes('causal')
      ? 'Zero this future score when the causal mask is on.'
      : 'Keep the score because the token is at or before the current position.';
  if (field.startsWith('weight_'))
    return 'Turn the score into a softmax weight relative to the row maximum. Masked positions and scores more than 64 below the maximum get zero weight.';
  if (field.startsWith('max_')) return 'Find the largest allowed value in the row so the largest exponent can be zero.';
  if (field.startsWith('den_')) return 'Add the weights to get the total used for normalization.';
  if (/^(?:prob_|(?:[ab]_)?A_)/.test(field))
    return 'Divide this weight by the row total to get its share of the probability.';
  if (/^(?:[ab]_)?out_/.test(field)) return 'Mix the value vectors using the attention weights for this query.';
  if (field === 'argmax') return 'Choose the first vocabulary entry with the highest probability.';
  if (rule.startsWith('MAX(0,')) return 'Apply ReLU by replacing negative values with zero.';
  if (/^\w+ \* \w+( \+ \w+ \* \w+)+$/.test(rule))
    return 'Compute a dot product by multiplying matching entries and adding their products.';
}

const arithmetic = {
  '+': ['Add', 'sum'],
  '-': ['Subtract', 'difference'],
  '*': ['Multiply', 'product'],
  '/': ['Divide', 'quotient'],
} as const;

const functions: Record<string, [string, string]> = {
  [FunctionName.Abs]: ['Absolute value', 'magnitude'],
  [FunctionName.Round]: ['Round', 'rounded'],
  EXP: ['Raise e to a power', 'exponential'],
  [FunctionName.Power]: ['Raise to a power', 'power'],
  [FunctionName.Sqrt]: ['Square root', 'root'],
  [FunctionName.Max]: ['Take largest', 'maximum'],
  [FunctionName.Sum]: ['Add all', 'sum'],
};

const decimalPattern = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

const parser = new Parser();
const evaluators = new WeakMap<WtEngine, Evaluator>();

function evaluatorFor(engine: WtEngine) {
  let evaluator = evaluators.get(engine);
  if (!evaluator) {
    evaluator = new Evaluator(engine.getFunctionRegistry(), undefined, undefined, engine.getDecimalOptions());
    evaluators.set(engine, evaluator);
  }
  return evaluator;
}

// Replay only the chosen branch, using the workbook's decimal settings and functions.
export function pseudocode(
  engine: WtEngine,
  field: string,
  hidden: Set<string>,
  read?: (path: string) => string,
): Instruction[] {
  const { rule, dependencies, error } = engine.explain(field);
  if (!rule || (!read && error) || hidden.has(field) || dependencies.some((dep) => hidden.has(dep))) return [];
  const parsed = parser.parse(rule);
  if (!parsed.ok) return [];
  const board = engine.getBlackboard();
  // Editable numbers are stored as text. The standalone evaluator needs
  // the decimal flag that the compiler normally supplies for numericInput.
  const scope: Record<string, NonNullable<ReturnType<typeof board.get>>> = {};
  for (const dep of dependencies) {
    const cell = board.get(dep);
    if (!cell) return [];
    const draft = read?.(dep);
    if (draft === 'Error') {
      if (cell.kind === 'error') {
        scope[dep] = cell;
        continue;
      }
      return [];
    }
    if (cell.kind === 'error') {
      if (draft === undefined) {
        scope[dep] = cell;
        continue;
      }
      const value = draft === '' ? null : draft;
      const decimal = typeof value === 'string' && (engine.isDecimalInput(dep) || decimalPattern.test(value));
      scope[dep] = decimal ? { kind: 'value', value, decimal: true } : { kind: 'value', value };
      continue;
    }
    const value = draft === undefined || draft === String(cell.value) ? cell.value : draft === '' ? null : draft;
    const decimal = typeof value === 'string' && (engine.isDecimalInput(dep) || cell.decimal === true);
    scope[dep] = decimal ? { kind: 'value', value, decimal: true } : { kind: 'value', value };
  }
  const evaluator = evaluatorFor(engine);
  const lines: Instruction[] = [];
  const names = new Map<string, number>();

  function visit(node: ASTNode, final = false): { text: string; value: EngineValue } | undefined {
    let expression: string;
    let action = 'Assign';
    let name = 'value';
    if (node.type === AstNodeType.Identifier) {
      if (!final) {
        const result = evaluator.evaluate(node, scope);
        if (!result.ok) return;
        return { text: node.name, value: result.value };
      }
      expression = node.name;
      action = 'Copy';
    } else if (node.type === AstNodeType.Literal) {
      expression = node.raw ?? JSON.stringify(node.value);
      if (!final) return { text: expression, value: node.value };
    } else if (node.type === AstNodeType.UnaryExpression) {
      const operand = visit(node.argument);
      if (!operand) return;
      expression = node.operator + '(' + operand.text + ')';
      [action, name] = node.operator === '-' ? ['Negate', 'negative'] : ['Not', 'negated'];
    } else if (node.type === AstNodeType.BinaryExpression) {
      const left = visit(node.left);
      if (!left) return;
      if (node.operator === '&&' || node.operator === '||') {
        if (typeof left.value !== 'boolean') return;
        const and = node.operator === '&&';
        const skip = left.value !== and;
        const right = skip ? undefined : visit(node.right);
        if (!skip && !right) return;
        expression = left.text + ' ' + node.operator + ' ' + (right ? right.text : '(skipped)');
        action = and ? 'And' : 'Or';
        name = 'condition';
      } else {
        const right = visit(node.right);
        if (!right) return;
        expression = left.text + ' ' + node.operator + ' ' + right.text;
        if (!(node.operator in arithmetic)) {
          if (!final) {
            const result = evaluator.evaluate(node, scope);
            if (!result.ok) return;
            return { text: expression, value: result.value };
          }
          action = 'Compare';
        } else [action, name] = arithmetic[node.operator as keyof typeof arithmetic];
      }
    } else if (node.type === AstNodeType.CallExpression && node.callee === FunctionName.If) {
      const [test, yes, no] = node.args;
      const condition = visit(test);
      if (!condition || typeof condition.value !== 'boolean') return;
      lines.push({
        action: 'Check',
        code: 'if ' + condition.text,
        value: condition.value ? 'True → then' : 'False → else',
      });
      return visit(condition.value ? yes : no, final);
    } else if (node.type === AstNodeType.CallExpression) {
      const args = node.args.map((arg) => visit(arg));
      if (args.some((arg) => arg === undefined)) return;
      [action, name] = functions[node.callee] ?? ['Call', 'value'];
      expression = node.callee.toLowerCase() + '(' + args.map((arg) => arg?.text).join(', ') + ')';
    } else return;

    const result = evaluator.evaluate(node, scope);
    if (!result.ok) return;
    const count = (names.get(name) ?? 0) + 1;
    names.set(name, count);
    const target = final ? field : name + '_' + count;
    lines.push({ action, code: target + ' ← ' + expression, value: String(result.value) });
    return { text: target, value: result.value };
  }
  return visit(parsed.node, true) ? lines : [];
}
