import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import MarkdownIt from 'markdown-it';

export const languages = [
  { id: 'typescript', title: 'TypeScript', syntax: 'ts', file: 'invoice.mts', run: 'node invoice.mts' },
  { id: 'python', title: 'Python', syntax: 'python', file: 'invoice.py', run: '.venv/bin/python invoice.py' },
  { id: 'dotnet', title: '.NET', syntax: 'cs', file: 'Program.cs', run: 'dotnet run' },
  { id: 'c', title: 'C', syntax: 'c', file: 'invoice.c', run: './invoice' },
];

const markdown = new MarkdownIt();

export function snippets(source) {
  const tokens = markdown.parse(source, {});
  const blocks = [];
  let title;
  for (const [index, token] of tokens.entries()) {
    if (token.type === 'heading_open') title = tokens[index + 1].content;
    if (token.type === 'fence') {
      const [syntax, kind] = token.info.trim().split(/\s+/);
      blocks.push({ title, syntax, kind, code: token.content });
    }
  }
  return blocks;
}

// Both the static site and the isolated package tests read the example from the published guide.
export function readExample(root, language) {
  const source = readFileSync(join(root, 'bindings', language.id, 'README.md'), 'utf8');
  const blocks = snippets(source);
  const matches = blocks.filter(({ title, syntax }) => title === 'Calculate an invoice' && syntax === language.syntax);
  const instructions = blocks.filter(({ syntax }) => syntax === 'sh');
  const setup = instructions.filter(
    ({ title }) => title === (language.id === 'c' ? 'Build the example' : 'Install from the SDK'),
  );
  if (matches.length !== 1 || setup.length !== (language.id === 'c' ? 2 : 1)) {
    throw new Error(`Expected one invoice program and setup instructions for ${language.title}`);
  }
  return { ...language, program: matches[0].code, setup: setup.map((item) => item.code), blocks };
}
