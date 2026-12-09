import { readFileSync, readdirSync } from 'node:fs';

const changelogIndex = new URL('../CHANGELOG.md', import.meta.url);
const releaseDirectory = new URL('../docs/changelog/', import.meta.url);
const releaseIndexHeading = '\n## Releases\n';
const releaseLink = /^- \[([\w.+-]+)\]\(docs\/changelog\/\1\.md\)/gm;
const releaseHeading = /^## \[([^\]]+)\] - \d{4}-\d{2}-\d{2}$/;

function readChangelog() {
  const index = readFileSync(changelogIndex, 'utf8').replaceAll('\r\n', '\n');
  const indexStart = index.indexOf(releaseIndexHeading);
  if (indexStart < 0) throw new Error('CHANGELOG.md is missing its Releases section');

  const links = index.slice(indexStart + releaseIndexHeading.length).matchAll(releaseLink);
  const versions = Array.from(links, ([, version]) => version);
  if (versions.length === 0) throw new Error('CHANGELOG.md has no release links');

  const unlisted = new Set(readdirSync(releaseDirectory).filter((name) => name.endsWith('.md')));
  const releases = versions.map((version) => {
    const filename = `${version}.md`;
    if (!unlisted.delete(filename)) {
      throw new Error(`Missing or repeated release file in CHANGELOG.md: ${filename}`);
    }
    const markdown = readFileSync(new URL(filename, releaseDirectory), 'utf8')
      .replaceAll('\r\n', '\n')
      .trimEnd();
    const headingEnd = markdown.indexOf('\n');
    const heading = headingEnd < 0 ? markdown : markdown.slice(0, headingEnd);
    if (releaseHeading.exec(heading)?.[1] !== version) {
      throw new Error(`Release heading in ${filename} must match ${version} and include its date`);
    }
    const notes = headingEnd < 0 ? '' : markdown.slice(headingEnd + 1).trim();
    if (!notes) throw new Error(`Empty release notes in ${filename}`);
    return { version, markdown, notes };
  });

  if (unlisted.size > 0) {
    throw new Error(`Release files missing from CHANGELOG.md: ${Array.from(unlisted).join(', ')}`);
  }
  return { unreleased: index.slice(0, indexStart).trimEnd(), releases };
}

export function renderChangelog() {
  const { unreleased, releases } = readChangelog();
  return `${[unreleased, ...releases.map(({ markdown }) => markdown)].join('\n\n')}\n`;
}

export function readReleaseNotes(version) {
  const { releases } = readChangelog();
  const release = releases.find((entry) => entry.version === version);
  if (!release) throw new Error(`Release notes are missing for ${version}`);
  return `${release.notes}\n`;
}
