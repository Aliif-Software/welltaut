const normalize = (text) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}#]+/gu, ' ')
    .trim();

export function searchIndex(records) {
  return records.map((entry) => ({
    ...entry,
    name: normalize((entry.section || entry.title).split(/[<(]/)[0]),
    heading: normalize(entry.title + ' ' + entry.section),
    page: normalize(entry.slug),
    content: normalize(entry.text),
    literal: entry.text.toLowerCase(),
  }));
}

function score(record, phrase, terms, input) {
  const literal = input.toLowerCase();
  let weight = 0;
  for (const term of terms) {
    if (record.heading.includes(term)) weight += 12;
    else if (!record.content.includes(term)) return 0;
    else weight += 1;
  }
  // Punctuation distinguishes set_value from SetValue and WT_INVALID_COMMAND from ordinary prose.
  if (record.literal.includes(literal)) weight += 35;
  if (!record.anchor && (record.page === phrase || (phrase === 'net' && record.slug === 'dotnet'))) weight += 80;
  if (phrase === 'install' && record.slug === 'getting-started' && record.anchor === 'install') weight += 45;
  if (record.name === phrase) weight += record.section.startsWith(input) ? 100 : 90;
  else if (record.name.startsWith(phrase)) weight += 40;
  else if (record.name.includes(phrase)) weight += 25;
  else if (record.content.includes(phrase)) weight += 5;
  if (!record.anchor) weight += 2;
  return weight;
}

export function findResults(index, input) {
  const literal = input.trim().toLowerCase();
  const alias = { 'c#': '.net', dotnet: '.net', js: 'typescript', javascript: 'typescript', wasm: 'webassembly' }[
    literal
  ];
  const phrase = normalize(typeof alias === 'string' ? alias : literal);
  if (!phrase) return input.trim() ? [] : index.filter((item) => !item.anchor).slice(0, 6);
  const terms = [...new Set(phrase.split(' '))];
  return index
    .map((item) => ({ item, score: score(item, phrase, terms, input.trim()) }))
    .filter((entry) => entry.score)
    .sort((a, b) => b.score - a.score)
    .slice(0, 24)
    .map((entry) => entry.item);
}

function excerpt(text, query) {
  const at = text.toLowerCase().indexOf(query.trim().toLowerCase());
  const start = at > 50 ? text.lastIndexOf(' ', at - 30) + 1 : 0;
  return (start ? '…' : '') + text.slice(start, start + 125).trim() + (start + 125 < text.length ? '…' : '');
}

export function enableSearch() {
  const { base, index: url } = document.documentElement.dataset;
  const trigger = document.querySelector('.search-trigger');
  const dialog = document.querySelector('#search-dialog');
  const input = dialog.querySelector('input');
  const results = dialog.querySelector('[role="listbox"]');
  const status = dialog.querySelector('[role="status"]');
  let index;
  let loading;
  let position = -1;
  let submitted = false;
  const keys = trigger.querySelector('kbd');
  if (navigator.platform?.includes('Mac')) keys.textContent = '⌘ K';
  trigger.hidden = false;
  function select(next) {
    const options = results.children;
    if (!options.length) return;
    options[position]?.setAttribute('aria-selected', 'false');
    position = (next + options.length) % options.length;
    const option = options[position];
    option.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }
  function refresh() {
    if (!index) return;
    const found = findResults(index, input.value);
    results.replaceChildren();
    input.removeAttribute('aria-activedescendant');
    position = -1;
    status.textContent = !found.length
      ? 'No matches. Try a field name, method or error code.'
      : input.value.trim()
        ? (found.length === 24 ? 'Top 24' : found.length) + (found.length === 1 ? ' result' : ' results')
        : 'Start here';
    found.forEach(({ slug, anchor, title, section, text, language }, i) => {
      const option = document.createElement('a');
      option.id = 'result-' + i;
      option.href =
        base +
        (slug === 'overview' ? '' : '/' + slug) +
        (language ? '?lang=' + language : '') +
        (anchor ? '#' + anchor : '');
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');
      option.tabIndex = -1;
      const name = document.createElement('strong');
      name.textContent = section || title;
      const snippet = document.createElement('span');
      const preview = excerpt(text, input.value);
      if (section) snippet.append(title + ' · ');
      const at = preview.toLowerCase().indexOf(input.value.trim().toLowerCase());
      if (at < 0 || !input.value.trim()) snippet.append(preview);
      else {
        const after = at + input.value.trim().length;
        const hit = document.createElement('mark');
        hit.textContent = preview.slice(at, after);
        snippet.append(preview.slice(0, at), hit, preview.slice(after));
      }
      option.append(name, snippet);
      option.addEventListener('click', () => dialog.close());
      results.append(option);
    });
    select(0);
  }
  async function open() {
    if (!dialog.open) dialog.showModal();
    input.select();
    if (!index) {
      status.textContent = 'Loading search…';
      try {
        loading ??= fetch(url)
          .then((response) => {
            if (!response.ok) throw new Error('Search unavailable');
            return response.json();
          })
          .then(searchIndex);
        index = await loading;
      } catch {
        loading = undefined;
        submitted = false;
        status.textContent = 'Could not load the search index. Reopen search to try again or use the chapter list.';
        return;
      }
    }
    if (!dialog.open) return;
    refresh();
    if (submitted) {
      submitted = false;
      results.children[position]?.click();
    }
  }
  trigger.addEventListener('click', open);
  dialog.querySelector('button').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    submitted = false;
  });
  input.addEventListener('input', () => {
    submitted = false;
    refresh();
  });
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      // A search input can otherwise consume Escape just to clear its value.
      event.preventDefault();
      dialog.close();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      // Respect a quick submission even if the first search is still downloading.
      if (!index) submitted = Boolean(loading);
      else results.children[position]?.click();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      select(position + (event.key === 'ArrowDown' ? 1 : -1));
    }
  });
  document.addEventListener('keydown', (event) => {
    const shortcut = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k';
    const slash = event.key === '/' && !event.target.closest('input, textarea, [contenteditable]');
    if (!event.isComposing && !document.querySelector('#chapters.open') && (shortcut || slash)) {
      event.preventDefault();
      open();
    }
  });
}
