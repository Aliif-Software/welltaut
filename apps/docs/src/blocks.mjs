import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import csharp from 'highlight.js/lib/languages/csharp';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import python from 'highlight.js/lib/languages/python';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';

import { pagePath } from './catalog.mjs';
import { escape, icon } from './html.mjs';

for (const [name, syntax] of Object.entries({ bash, c, csharp, javascript, json, python, typescript, xml })) {
  hljs.registerLanguage(name, syntax);
}

const labels = {
  ts: 'TypeScript',
  typescript: 'TypeScript',
  js: 'JavaScript',
  javascript: 'JavaScript',
  sh: 'Shell',
  bash: 'Shell',
  html: 'HTML',
  tsx: 'TSX',
  json: 'JSON',
  cs: 'C#',
  python: 'Python',
  c: 'C',
  text: 'Output',
};

export function codeBlock(code, syntax, options = {}) {
  const title = options.file ?? labels[syntax] ?? syntax;
  const text = code.trimEnd();
  let highlighted = hljs.getLanguage(syntax)
    ? hljs.highlight(text, { language: syntax, ignoreIllegals: true }).value
    : escape(text);
  if (options.signatures) {
    const lines = highlighted.split('\n');
    for (const [index, id] of options.signatures)
      lines[index] = `<span class="signature" id="${id}">${lines[index]}</span>`;
    highlighted = lines.join('\n');
  }
  const play = options.play
    ? `<a class="play-schema" href="${escape(options.play)}">${icon('run', 15)} Try in playground</a>`
    : '';
  const download = options.file
    ? `<a download href="${options.base}/examples/${options.folder || ''}${options.file}" aria-label="Download ${options.file}" title="Download ${options.file}">${icon('download', 16)}</a>`
    : '';
  return `<div class="code">
    <div class="code-tools"><span>${escape(title)}</span>${play}${download}
      <button type="button" data-wrap aria-pressed="false" aria-label="Wrap long lines" title="Wrap long lines" hidden>${icon('wrap', 17)}</button>
      <button type="button" data-copy aria-label="Copy ${escape(title || 'code')}" title="Copy code" hidden>
        ${icon('copy', 16)}<span>Copy</span>
      </button>
    </div>
    <pre tabindex="0" aria-label="${escape(title || 'Code example')}"><code>${highlighted}</code></pre>
  </div>`;
}

function invoice(rows) {
  return `<figure class="invoice" aria-label="Invoice line" data-rows="${escape(JSON.stringify(rows))}">
    <div class="flow">
      <div class="price"><span>Unit price</span><b>12.49</b></div>
      <div class="quantity">
        <label for="qty">Quantity</label>
        <div class="stepper">
          <button type="button" data-step="-1" aria-label="Decrease quantity" disabled>−</button>
          <input id="qty" type="number" min="1" max="${rows.length}" aria-describedby="invoice-status" step="1" value="2" inputmode="numeric" disabled>
          <button type="button" data-step="1" aria-label="Increase quantity" disabled>+</button>
        </div>
      </div>
      <svg class="dependencies" viewBox="0 0 110 116" fill="none" preserveAspectRatio="none" aria-hidden="true">
        <path d="M1 25H27C48 25 37 58 58 58H108M1 91H27C48 91 37 58 58 58" />
        <circle cx="2" cy="25" r="3"/><circle cx="2" cy="91" r="3"/><circle cx="108" cy="58" r="3"/>
      </svg>
      <div class="result">
        <span>Total</span>
        <output for="qty" aria-live="polite">${rows[1].total}</output>
        <code>price * qty</code>
      </div>
    </div>
    <figcaption>
      <span id="invoice-status" data-invoice-status>2 × 12.49 = ${rows[1].total}</span>
      <button type="button" data-reset hidden>${icon('reset', 15)} Reset</button>
      <a data-play href="${rows[1].href}">${icon('run', 15)} Open in playground</a>
    </figcaption>
  </figure>`;
}

function setup(example) {
  if (example.id === 'c') {
    return `<p>Save <code>invoice.c</code> in the SDK directory. Install the json-c development files, then compile the program for your platform.</p>
      <p>macOS with Homebrew</p>${codeBlock(example.setup[0], 'sh')}
      <p>Linux</p>${codeBlock(example.setup[1], 'sh')}`;
  }
  const note = {
    typescript: 'Use Node 24. Run these commands in the extracted SDK.',
    python:
      'Use Python 3.11 or newer. On Windows, use <code>.venv\\Scripts\\python.exe</code> for the virtual environment.',
    dotnet: 'Use a .NET 10 or 11 SDK. Check that <code>manifest.json</code> lists your process architecture.',
  }[example.id];
  return `<p>${note}</p>${codeBlock(example.setup[0], 'sh')}
    <p>Save the program as <code>${example.file}</code> in the working directory and run <code>${example.run}</code>.</p>`;
}

function tabs(kind, { examples, base, page }) {
  const isProgram = kind !== 'setup';
  const folder = page.programs.length ? page.slug + '/' : '';
  const buttons = examples
    .map(
      ({ id, title }) => `<button type="button" id="${kind}-tab-${id}" role="tab"
    aria-controls="${kind}-panel-${id}" data-language="${id}">${title}</button>`,
    )
    .join('');
  const panels = examples
    .map((example) => {
      const { id, title, program, file } = example;
      const link = pagePath(base, id);
      return `<div id="${kind}-panel-${id}" class="example" data-panel="${id}">
      <h3 class="fallback-label">${title}</h3>
      ${isProgram ? codeBlock(program, example.syntax, { file, folder, base }) : setup(example)}
      <div class="example-links">
        ${
          isProgram
            ? `<a href="${pagePath(base, 'getting-started')}?lang=${id}#install">Install for ${title}</a>`
            : `<a href="${base}?lang=${id}#run-the-invoice">View program</a>`
        }
        <a href="${link}">${title} guide</a>
        <a href="${pagePath(base, id === 'typescript' ? 'engine' : id + '-api')}">${title} API</a>
      </div>
    </div>`;
    })
    .join('');
  return `<div class="examples"><div class="language-tabs" role="tablist" aria-label="Programming language" hidden>${buttons}</div>${panels}</div>`;
}

export function renderBlock({ content, info, meta }, context) {
  const syntax = info.trim().split(/\s+/)[0];
  if (info.endsWith(' example')) {
    const examples = context.page.programs;
    return syntax === examples[0].syntax ? tabs('programs', { ...context, examples }) : '';
  }
  if (syntax === 'invoice') return invoice(context.rows);
  if (syntax === 'programs' || syntax === 'setup') return tabs(syntax, context);
  return codeBlock(content, syntax, meta ?? {});
}

// Plain Markdown downloads include the same runnable programs as the HTML.
export function plainMarkdown(source, examples) {
  return source
    .replace(/^(\x60{3}\w+) (?:example|playground)$/gm, '$1')
    .replace(/^\x60{3}(invoice|programs|setup)\n(?:[ \t]*\n)*\x60{3}$/gm, (_, block) => {
      if (block === 'invoice') return '2 × 12.49 = 24.98. At a quantity of 3 the total is 37.47.';
      return examples
        .map((example) => {
          const { title, syntax, program, file, run } = example;
          const fence = (language, code) => '```' + language + '\n' + code.trimEnd() + '\n```';
          const detail =
            block === 'programs'
              ? file + '\n\n' + fence(syntax, program)
              : example.setup.map((code) => fence('sh', code)).join('\n\n') + '\n\nRun `' + run + '`.';
          return '### ' + title + '\n\n' + detail;
        })
        .join('\n\n');
    });
}
