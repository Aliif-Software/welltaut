import type { NavigateFunction } from 'react-router-dom';

import { demos, matchDemo } from '../demos/registry';

const LANG_STORAGE_KEY = 'welltaut-docs-lang';

function saveLanguage(id: string): void {
  try {
    localStorage.setItem(LANG_STORAGE_KEY, id);
  } catch {
    /* Storage can be unavailable in private browsing. */
  }
}

function readLanguage(): string | null {
  try {
    return localStorage.getItem(LANG_STORAGE_KEY);
  } catch {
    return null;
  }
}

function isClientRoute(href: string): boolean {
  if (
    href === '/' ||
    href === '/demos' ||
    matchDemo(href) ||
    demos.some((demo) => demo.legacy === href) ||
    href === '/playground' ||
    href === '/docs'
  )
    return true;
  if (href.startsWith('/docs/')) {
    return !/\/(assets|source|examples|markdown|data)\//.test(href);
  }
  return false;
}

interface InvoiceRow {
  readonly total: string;
  readonly href: string;
}

function wireInvoice(container: HTMLElement, cleanups: (() => void)[]): void {
  const panel = container.querySelector<HTMLElement>('.invoice');
  if (!panel) return;
  const rowsRaw = panel.dataset.rows;
  const input = panel.querySelector<HTMLInputElement>('input');
  const total = panel.querySelector<HTMLOutputElement>('output');
  const note = panel.querySelector<HTMLElement>('[data-invoice-status]');
  const reset = panel.querySelector<HTMLButtonElement>('[data-reset]');
  const play = panel.querySelector<HTMLAnchorElement>('[data-play]');
  if (!rowsRaw || !input || !total || !note || !reset || !play) return;
  const rows = JSON.parse(rowsRaw) as readonly InvoiceRow[];
  const buttons = [...panel.querySelectorAll<HTMLButtonElement>('[data-step]')];
  const initial = Number(input.defaultValue);
  let qty = initial;

  const update = (value: number): void => {
    const row = Number.isInteger(value) ? rows[value - 1] : undefined;
    if (!row) {
      input.setAttribute('aria-invalid', 'true');
      note.textContent = `Enter a whole number from 1 to ${rows.length}.`;
      total.value = '-';
      reset.hidden = false;
      play.removeAttribute('href');
      return;
    }
    qty = value;
    input.removeAttribute('aria-invalid');
    input.value = String(qty);
    total.value = row.total;
    note.textContent = `${qty} × 12.49 = ${row.total}`;
    reset.hidden = qty === initial;
    play.href = row.href;
    for (const button of buttons) {
      button.disabled = !rows[qty + Number(button.dataset.step) - 1];
    }
  };

  input.disabled = false;
  for (const button of buttons) {
    const onClick = () => update(qty + Number(button.dataset.step));
    button.addEventListener('click', onClick);
    cleanups.push(() => button.removeEventListener('click', onClick));
  }
  const onInput = () => update(input.valueAsNumber);
  const onReset = () => {
    update(initial);
    input.focus();
  };
  input.addEventListener('input', onInput);
  reset.addEventListener('click', onReset);
  cleanups.push(() => {
    input.removeEventListener('input', onInput);
    reset.removeEventListener('click', onReset);
  });
  update(input.valueAsNumber);
}

function wireLanguageTabs(container: HTMLElement, cleanups: (() => void)[]): void {
  const tabs = [...container.querySelectorAll<HTMLButtonElement>('[data-language]')];
  const tabBar = container.querySelector<HTMLElement>('.language-tabs');
  if (!tabs.length || !tabBar) return;
  const ids = tabs.map((tab) => tab.dataset.language ?? '').filter(Boolean);
  const requested = new URLSearchParams(window.location.search).get('lang');
  const stored = readLanguage();

  const select = (id: string): void => {
    for (const panel of container.querySelectorAll<HTMLElement>('[data-panel]')) {
      panel.hidden = panel.dataset.panel !== id;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', panel.id.replace('-panel-', '-tab-'));
      const heading = panel.querySelector('h3');
      if (heading) heading.hidden = true;
    }
    for (const tab of tabs) {
      const active = tab.dataset.language === id;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    }
  };

  const choose = (tab: HTMLButtonElement): void => {
    const id = tab.dataset.language;
    if (!id) return;
    select(id);
    saveLanguage(id);
    const url = new URL(window.location.href);
    url.searchParams.set('lang', id);
    window.history.replaceState(window.history.state, '', url);
  };

  tabs.forEach((tab, index) => {
    const onClick = () => choose(tab);
    const onKeyDown = (event: KeyboardEvent) => {
      const deltaMap: Readonly<Record<string, number>> = {
        ArrowLeft: index - 1,
        ArrowRight: index + 1,
        Home: 0,
        End: tabs.length - 1,
      };
      const target = deltaMap[event.key];
      if (target === undefined) return;
      event.preventDefault();
      const next = tabs[(target + tabs.length) % tabs.length];
      if (next) {
        choose(next);
        next.focus();
      }
    };
    tab.addEventListener('click', onClick);
    tab.addEventListener('keydown', onKeyDown);
    cleanups.push(() => {
      tab.removeEventListener('click', onClick);
      tab.removeEventListener('keydown', onKeyDown);
    });
  });

  tabBar.hidden = false;
  if (requested && ids.includes(requested)) saveLanguage(requested);
  const initial = [requested, stored, ids[0]].find((candidate): candidate is string =>
    Boolean(candidate && ids.includes(candidate)),
  );
  if (initial) select(initial);
}

function wireWrapping(container: HTMLElement, cleanups: (() => void)[]): void {
  if (typeof ResizeObserver === 'undefined') return;
  const update = (pre: HTMLElement): void => {
    const toggle = pre.closest('.code')?.querySelector<HTMLButtonElement>('[data-wrap]');
    if (!toggle) return;
    toggle.hidden = !pre.classList.contains('wrapped') && pre.scrollWidth <= pre.clientWidth;
  };
  const observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      if (entry.target instanceof HTMLElement) update(entry.target);
    }
  });
  for (const button of container.querySelectorAll<HTMLButtonElement>('[data-wrap]')) {
    const pre = button.closest('.code')?.querySelector<HTMLElement>('pre');
    if (!pre) continue;
    observer.observe(pre);
    const onClick = () => {
      const active = pre.classList.toggle('wrapped');
      button.setAttribute('aria-pressed', String(active));
      update(pre);
    };
    button.addEventListener('click', onClick);
    cleanups.push(() => button.removeEventListener('click', onClick));
  }
  let disposed = false;
  cleanups.push(() => {
    disposed = true;
    observer.disconnect();
  });
  void document.fonts?.ready.then(() => {
    if (disposed) return;
    container.querySelectorAll<HTMLElement>('.code pre').forEach(update);
  });
}

function wireCopy(container: HTMLElement, notify: (text: string) => void, cleanups: (() => void)[]): void {
  for (const button of container.querySelectorAll<HTMLButtonElement>('[data-copy]')) {
    button.hidden = false;
    const onClick = async () => {
      const code = button.closest('.code')?.querySelector('code');
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code.textContent ?? '');
        notify('Copied code');
      } catch {
        const range = document.createRange();
        range.selectNodeContents(code);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        notify('Code selected. Use your device copy command.');
      }
    };
    button.addEventListener('click', onClick);
    cleanups.push(() => button.removeEventListener('click', onClick));
  }
}

function wireLinks(container: HTMLElement, navigate: NavigateFunction, cleanups: (() => void)[]): void {
  const onClick = (event: MouseEvent) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const target = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
    if (!target || target.hasAttribute('download') || target.target === '_blank') return;
    const rawHref = target.getAttribute('href');
    if (!rawHref || rawHref.startsWith('#')) return;
    let url: URL;
    try {
      url = new URL(rawHref, window.location.href);
    } catch {
      return;
    }
    if (url.origin !== window.location.origin) return;
    if (!isClientRoute(url.pathname)) return;
    event.preventDefault();
    void navigate(`${url.pathname}${url.search}${url.hash}`);
  };
  container.addEventListener('click', onClick);
  cleanups.push(() => container.removeEventListener('click', onClick));
}

export function enhanceDocsArticle(
  container: HTMLElement,
  navigate: NavigateFunction,
  notify: (text: string) => void,
): () => void {
  const cleanups: (() => void)[] = [];
  wireInvoice(container, cleanups);
  wireLanguageTabs(container, cleanups);
  wireWrapping(container, cleanups);
  wireCopy(container, notify, cleanups);
  wireLinks(container, navigate, cleanups);
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

export function attachOutlineSpy(headingIds: readonly string[], onActiveChange: (id: string) => void): () => void {
  if (!headingIds.length || typeof window === 'undefined') return () => undefined;
  let active = '';
  const sync = () => {
    const atBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
    let next = '';
    if (atBottom) {
      next = headingIds[headingIds.length - 1] ?? '';
    } else {
      for (const id of headingIds) {
        const element = document.getElementById(id);
        if (element && element.getBoundingClientRect().top <= 125) {
          next = id;
        }
      }
    }
    if (next !== active) {
      active = next;
      onActiveChange(active);
    }
  };
  window.addEventListener('scroll', sync, { passive: true });
  window.addEventListener('resize', sync);
  sync();
  return () => {
    window.removeEventListener('scroll', sync);
    window.removeEventListener('resize', sync);
  };
}
