import { enableInvoice } from './invoice.mjs';
import { enableSearch } from './search.mjs';

const root = document.documentElement;
const find = (selector) => document.querySelector(selector);
const all = (selector) => [...document.querySelectorAll(selector)];

function save(key, value) {
  try {
    localStorage.setItem('welltaut-docs-' + key, value);
  } catch {
    /* The controls still work without storage. */
  }
}

function enableTheme() {
  const button = find('.theme');
  const preference = window.matchMedia('(prefers-color-scheme: dark)');
  function sync() {
    const mode = root.classList.contains('dark')
      ? 'dark'
      : root.dataset.theme || (preference.matches ? 'dark' : 'light');
    button.dataset.next = mode === 'dark' ? 'light' : 'dark';
    button.setAttribute('aria-label', 'Switch to ' + button.dataset.next + ' mode');
  }
  button.hidden = false;
  button.addEventListener('click', () => {
    const next = button.dataset.next;
    root.dataset.theme = next;
    root.classList.toggle('dark', next === 'dark');
    try {
      localStorage.setItem('theme', next);
    } catch {
      /* The controls still work without storage. */
    }
    sync();
  });
  preference.addEventListener('change', sync);
  sync();
}

function enableTabs() {
  const tabs = all('[data-language]');
  if (!tabs.length) return;
  const ids = tabs.map((tab) => tab.dataset.language);
  const requested = new URLSearchParams(location.search).get('lang');
  let initial;
  try {
    initial = localStorage.getItem('welltaut-docs-lang');
  } catch {
    /* Use the first example. */
  }
  function select(id) {
    for (const panel of all('[data-panel]')) {
      panel.hidden = panel.dataset.panel !== id;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', panel.id.replace('-panel-', '-tab-'));
      panel.querySelector('h3').hidden = true;
    }
    for (const tab of tabs) {
      const active = tab.dataset.language === id;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    }
  }
  function choose(tab) {
    const id = tab.dataset.language;
    select(id);
    save('lang', id);
    const url = new URL(location.href);
    url.searchParams.set('lang', id);
    history.replaceState(history.state, '', url);
  }
  for (const [i, tab] of tabs.entries()) {
    tab.addEventListener('click', () => choose(tab));
    tab.addEventListener('keydown', (event) => {
      const target = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (target === undefined) return;
      event.preventDefault();
      const next = tabs[(target + tabs.length) % tabs.length];
      choose(next);
      next.focus();
    });
  }
  find('.language-tabs').hidden = false;
  if (ids.includes(requested)) save('lang', requested);
  select([requested, initial, ids[0]].find((id) => ids.includes(id)));
}

function enableWrapping() {
  if (!window.ResizeObserver) return;
  const update = (pre) => {
    const toggle = pre.closest('.code').querySelector('[data-wrap]');
    toggle.hidden = !pre.classList.contains('wrapped') && pre.scrollWidth <= pre.clientWidth;
  };
  const observer = new ResizeObserver((entries) => {
    for (const entry of entries) update(entry.target);
  });
  for (const button of all('[data-wrap]')) {
    const pre = button.closest('.code').querySelector('pre');
    observer.observe(pre);
    button.addEventListener('click', () => {
      const active = pre.classList.toggle('wrapped');
      button.setAttribute('aria-pressed', String(active));
      update(pre);
    });
  }
  document.fonts.ready.then(() => all('.code pre').forEach(update));
}

function enableCopy() {
  const message = find('.message');
  let timeout;
  function notify(text) {
    message.textContent = text;
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      message.textContent = '';
    }, 2300);
  }
  for (const button of all('[data-copy]')) {
    button.hidden = false;
    button.addEventListener('click', async () => {
      const code = button.closest('.code').querySelector('code');
      try {
        await navigator.clipboard.writeText(code.textContent);
        notify('Copied code');
      } catch {
        const range = document.createRange();
        range.selectNodeContents(code);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        notify('Code selected. Use your device’s copy command.');
      }
    });
  }
  const permalink = find('[data-permalink]');
  function sync() {
    const url = new URL(permalink.href);
    url.hash = location.hash;
    url.search = location.search;
    permalink.href = url.href;
  }
  sync();
  window.addEventListener('hashchange', sync);
  if (!navigator.clipboard) return;
  permalink.lastChild.textContent = 'Copy versioned link';
  permalink.addEventListener('click', async (event) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    sync();
    try {
      await navigator.clipboard.writeText(permalink.href);
      notify('Copied versioned link');
    } catch {
      location.assign(permalink.href);
    }
  });
}

function enableNavigation() {
  const version = find('.versions');
  const menu = find('.menu');
  const close = find('.close-menu');
  const chapters = find('#chapters');
  const scrim = find('.scrim');
  const layout = window.matchMedia('(max-width: 860px)');
  const main = find('main');
  const header = find('header');
  function setOpen(open) {
    menu.setAttribute('aria-expanded', String(open));
    chapters.classList.toggle('open', open);
    scrim.hidden = !open;
    main.inert = header.inert = open;
    if (open) close.focus();
    else if (layout.matches && chapters.contains(document.activeElement)) menu.focus();
  }
  menu.hidden = close.hidden = false;
  menu.addEventListener('click', () => setOpen(true));
  close.addEventListener('click', () => setOpen(false));
  scrim.addEventListener('click', () => setOpen(false));
  layout.addEventListener('change', () => setOpen(false));
  document.addEventListener('click', (event) => {
    if (!version.contains(event.target)) version.open = false;
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (version.open) {
      version.open = false;
      version.querySelector('summary').focus();
    }
    if (chapters.classList.contains('open')) setOpen(false);
  });
  const active = chapters.querySelector('[aria-current]');
  if (active.offsetTop + active.clientHeight > chapters.clientHeight) {
    chapters.scrollTop = active.offsetTop - chapters.clientHeight / 2;
  }
}

function enableOutline() {
  const local = find('.local-nav');
  local?.addEventListener('click', (event) => {
    if (event.target.closest('a')) local.open = false;
  });
  const links = all('.outline nav a');
  const sections = links.map((link) => document.getElementById(link.hash.slice(1)));
  if (!sections.length) return;
  let previous = -1;
  function sync() {
    const atBottom = window.scrollY + window.innerHeight >= root.scrollHeight - 2;
    const index = atBottom
      ? sections.length - 1
      : sections.findLastIndex((item) => item.getBoundingClientRect().top <= 125);
    if (previous === index) return;
    links[previous]?.removeAttribute('aria-current');
    links[index]?.setAttribute('aria-current', 'location');
    previous = index;
  }
  window.addEventListener('scroll', sync, { passive: true });
  window.addEventListener('resize', sync);
  sync();
}

enableTheme();
enableTabs();
enableWrapping();
enableCopy();
enableInvoice();
enableNavigation();
enableOutline();
enableSearch();
root.classList.add('enhanced');
