# LLM by Hand

Run `pnpm demo:ai-by-hand` from the repository root and open http://localhost:4203.
Run `pnpm --filter @welltaut/ai-by-hand run check` for type checking, lint, formatting, tests and the production build.
After building `@welltaut/site`, run `node apps/docs/tests/workbook-routing.mjs` (or add `--quick`) to verify rendered connector geometry across viewports.

## Try the workbook

- Open Self-attention and select a score. Inspect its query row and transposed key column.
  Turn on **Textbook view** to see the selected cell as a diagram. The arrows step through matching factors in a dot product or individual formula references. Select any diagram cell or formula value to follow it.
  Select a field in the formula to follow it. Use the chevrons beside ƒ𝑥 to go back or forward through selected fields without undoing edits.
  Expand **Calculation steps** for intermediate values or **Used by** to follow a result into another visible cell. Short calculations open automatically in the desktop sidebar.
  Clear **Full trace** to show only the selected cell’s immediate inputs and outputs. Check it to follow the inputs through every upstream grid.
  Right-click a cell, press **Shift+F10** on a focused cell, or use **Inspect** to expand the actual field dependencies and see their full decimal values. Shift+right-click keeps the browser menu.
  Expand a numbered step to see pseudocode, intermediate values and the path taken through each IF. The original formula and substituted values appear below it. Select a field to see its own steps, then use **Back** to return to the previous calculation.
- Hover a stepper, mask switch, temperature preset or training step to preview a change.
  Click to commit. Typed matrix edits preview while you type. Press Enter or leave the field to commit
  once, or press Escape to discard the draft. Use Ctrl or Command with Z to undo and add Shift to redo. Ctrl+Y also redoes an edit.
  Each lesson retains its edits and history while the workbook stays mounted.
- In **Solve by Hand**, choose a matrix, enter answers and cycle through hints.
  WellTaut checks exact integers and allows an absolute difference of 0.05 otherwise.
  Switching targets retains answers. Returning to Explore clears the practice session. Undo reopens it.
- Start the XOR challenge to zero the output weights. Match the four targets with as few edits as possible.
  Each changed weight or bias counts as an edit. Undo restores both the parameter and count.
- In Backpropagation, choose SGD, momentum or Adam and try to reach a loss below 0.01 in five steps.
  A win requires a training step with the original target of 1. Manual parameter or data changes
  invalidate the previous improvement. Training pauses if rounding leaves every parameter unchanged.
  **Check gradient** compares the analytical derivative to two speculative loss measurements.
- In Tiny LLM, choose a starter prompt and append the most probable token or choose a word.
  **Finish sentence** repeats the highest-probability choice until a period or the seven-token limit, including the prompt. Undo steps back one token at a time. The first maximum wins ties.
  Try “the cat”, “the dog” or “birds” with the default weights to compare different endings.
- The recurrent-state and Q-learning labs use the same transition API. Try changing a recurrent input
  between steps or alternating actions in the one-state environment.

## Calculation conventions

All input, forward, backward, optimizer, challenge and grading equations live in `src/engine`.
WellTaut runs in Decimal mode with 12-place division by default. Backpropagation uses 36 decimal places for
division and optimizer state, then rounds parameter updates to 12 places.
The grid shows two decimal places at most. The debugger retains engine precision.
Matrix inputs default to the range −100 to 100. Learning rate, discount, action and temperature
have their own validation rules. Rejected changes leave committed values intact.

Integer softmax subtracts the rounded row maximum from each rounded logit before exponentiation.
True softmax uses a pure registered `EXP` backed by `Math.exp`. Both exclude future positions from
the maximum and assign them zero mass under causal masking. Gaps above 64 have negligible mass
at this precision and return zero before exponentiation. RMSNorm adds 0.00001 before the square root.

`differentiate.ts` uses WellTaut's parser to generate reverse-mode derivative fields for the training graph.
It supports numeric literals, field references, negation, addition, subtraction, multiplication, division,
squares and ReLU written as `MAX(0, x)`. Unsupported expressions fail during generation.
The derivative convention at ReLU zero is 0. A central difference can disagree at that corner.
Gradient verification uses an epsilon of 0.0001 and never commits the samples.

Each training step updates the parameters, previous loss, step number, velocity and Adam moments together.
All three optimizer histories track the same gradients when switching algorithms.
Momentum uses 0.9 and Adam uses 0.9, 0.999 and epsilon 0.00000001.
Training stops at convergence or 100 steps. Each optional feedback lab stops at 20 steps.
Recurrent memory rounds to 12 places between steps. Each lesson retains the last 200 undo entries.

## Structure

The framework-independent builders create typed matrices, flat schema fields and metadata.
The workbook uses `EngineTransitions` for synchronous, validated feedback. The [Blood SDK](../../../apps/docs/content/api.md#state-transitions) supports the same steps in Python, .NET and C.
React uses `useWtEngine`, `useEngineVersion`, a per-lesson `EngineHistory` and memoized `useWtField` consumers.
The standalone entry point imports the shared demo theme and the workbook tokens from `src/styles.css`.
The CSS modules cover the lesson shell, matrix canvas, textbook view and debugger. The theme test checks token use and inline styles.
