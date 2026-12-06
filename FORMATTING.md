# Formatting Rules (Oxfmt)

This document describes the formatting rules enforced by **Oxfmt** (Oxc's official formatter).

## Configuration File

All rules are defined in `.oxfmtrc.json`.

## Formatting Rules

### Line Formatting

| Rule | Value | Description |
|------|-------|-------------|
| `printWidth` | `100` | Maximum line length before wrapping |
| `endOfLine` | `"lf"` | Unix-style line endings (LF) |
| `insertFinalNewline` | `true` | Always insert newline at end of file |

### Indentation

| Rule | Value | Description |
|------|-------|-------------|
| `tabWidth` | `2` | Use 2 spaces per indentation level |
| `useTabs` | `false` | Use spaces, not tabs |

### Quotes

| Rule | Value | Description |
|------|-------|-------------|
| `singleQuote` | `true` | Use single quotes for strings |
| `jsxSingleQuote` | `false` | Use double quotes in JSX |
| `quoteProps` | `"as-needed"` | Only quote object keys when necessary |

### Semicolons & Commas

| Rule | Value | Description |
|------|-------|-------------|
| `semi` | `true` | Always use semicolons |
| `trailingComma` | `"all"` | Use trailing commas wherever possible |

### Brackets & Spacing

| Rule | Value | Description |
|------|-------|-------------|
| `bracketSpacing` | `true` | Space inside object braces: `{ foo: bar }` |
| `bracketSameLine` | `false` | Put closing bracket on new line for multi-line elements |
| `arrowParens` | `"always"` | Always wrap arrow function params in parentheses |

### Object & Array Formatting

| Rule | Value | Description |
|------|-------|-------------|
| `objectWrap` | `"preserve"` | Preserve multi-line/single-line style based on original |

### Comments

| Rule | Value | Description |
|------|-------|-------------|
| `jsdoc.printWidth` | `80` | Wrap JSDoc comments at 80 characters |
| `jsdoc.capitalizeDescriptions` | `true` | Capitalize first letter of descriptions |
| `jsdoc.commentLineStrategy` | `"singleLine"` | Convert to single-line when possible |

### Import Organization

| Rule | Value | Description |
|------|-------|-------------|
| `sortImports.order` | `"asc"` | Sort in ascending order (a to z) |
| `sortImports.ignoreCase` | `true` | Case-insensitive sorting |
| `sortImports.newlinesBetween` | `true` | Add newlines between import groups |
| `sortImports.internalPattern` | `["^~/*", "^@/*"]` | Pattern for identifying internal imports |

**Import Group Order:**
1. `builtin` - Node.js built-in modules
2. `external` - External packages
3. `internal` / `subpath` - Internal modules
4. `parent` / `sibling` / `index` - Relative imports
5. `style` - Style imports
6. `unknown` - Unknown/other imports

### Special Files

| Rule | Value | Description |
|------|-------|-------------|
| `sortPackageJson` | `true` | Automatically sort package.json keys |

### Ignored Paths

The following patterns are excluded from formatting:
- `node_modules/**`
- `dist/**`
- `*.config.*`

## Example Output

### Before (Unformatted)
```typescript
import {foo,bar} from "./module";
const obj={a:1,b:2}
const fn=(x)=>x+1
```

### After (Formatted)
```typescript
import { bar, foo } from './module';

const obj = { a: 1, b: 2 };
const fn = (x) => x + 1;
```

## Running the Formatter

```bash
# Format all files
pnpm run format

# Check formatting (CI)
pnpm run format:check
```

## Performance

- Formats 34 files in ~150ms using 8 threads
- Uses Rust-based Oxc parser for maximum speed

## References

- [Oxfmt Documentation](https://oxc.rs/docs/guide/usage/formatter)
