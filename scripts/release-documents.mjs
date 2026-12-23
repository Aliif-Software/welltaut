// A Git tag may prefix the version with v. Never count the stable portion
// of a prerelease or a longer dotted version as a current reference.
const versionToken = (pattern) => new RegExp(String.raw`(?<![\w.])v?(${pattern})(?![\w+-]|\.\d)`, 'g');
export const prereleasePattern = versionToken(String.raw`\d+\.\d+\.\d+-(?:alpha|beta|rc)\.\d+`);
const prereleaseInstall = /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add)\b[^\n]*?@(?:rc|beta|next)\b/;

export function checkDocumentVersions(content, target, tag, { relPath, allowHistoricalPrereleases }) {
  const issues = [];
  if (!versionToken(RegExp.escape(target)).test(content)) {
    issues.push(`expected version "${target}" to match package.json`);
  }
  if (!allowHistoricalPrereleases) {
    for (const [, version] of content.matchAll(prereleasePattern)) {
      if (version !== target) issues.push(`contains stale "${version}" version reference`);
    }
  }
  if (tag === 'latest' && relPath.startsWith('packages/') && prereleaseInstall.test(content)) {
    issues.push('package README contains a prerelease install command');
  }
  return issues;
}
