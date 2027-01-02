import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { findSearchResults, getActiveSearchTarget, loadDocsSearchIndex } from './docs-store';
import type { IndexedDocsSearchRecord } from './types';

function excerpt(text: string, query: string): string {
  const trimmed = query.trim();
  const at = text.toLowerCase().indexOf(trimmed.toLowerCase());
  const start = at > 50 ? text.lastIndexOf(' ', at - 30) + 1 : 0;
  const slice = text.slice(start, start + 125).trim();
  return `${start ? '...' : ''}${slice}${start + 125 < text.length ? '...' : ''}`;
}

export interface DocsSearchController {
  readonly open: () => void;
  readonly shortcutLabel: string;
}

interface DocsSearchDialogProps {
  readonly openSignal: number;
  readonly onClose: () => void;
}

export function getSearchShortcutLabel(): string {
  if (typeof navigator !== 'undefined' && navigator.platform?.includes('Mac')) {
    return '⌘ K';
  }
  return 'Ctrl K';
}

export function DocsSearchDialog({ openSignal, onClose }: DocsSearchDialogProps) {
  const navigate = useNavigate();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const loadedBaseRef = useRef<string>('');
  const pendingSubmitRef = useRef(false);
  const inFlightBaseRef = useRef<string>('');
  const loadSeqRef = useRef(0);
  const [query, setQuery] = useState('');
  const [records, setRecords] = useState<readonly IndexedDocsSearchRecord[] | null>(null);
  const [editionLabel, setEditionLabel] = useState('');
  const [status, setStatus] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [activeBase, setActiveBase] = useState('/docs');

  const results = records ? findSearchResults(records, query) : [];
  const effectiveIndex = results.length ? Math.min(selectedIndex, results.length - 1) : -1;

  const navigateToResult = (item: IndexedDocsSearchRecord, base: string) => {
    dialogRef.current?.close();
    const target =
      base +
      (item.slug === 'overview' ? '' : `/${item.slug}`) +
      (item.language ? `?lang=${item.language}` : '') +
      (item.anchor ? `#${item.anchor}` : '');
    void navigate(target);
  };

  const ensureLoaded = (targetBase: string) => {
    if (loadedBaseRef.current === targetBase && records) return;
    if (inFlightBaseRef.current === targetBase) return;
    const seq = ++loadSeqRef.current;
    inFlightBaseRef.current = targetBase;
    loadedBaseRef.current = '';
    setRecords(null);
    setSelectedIndex(0);
    setEditionLabel('');
    pendingSubmitRef.current = false;
    setStatus('Loading search...');
    void loadDocsSearchIndex(targetBase)
      .then((loaded) => {
        if (seq !== loadSeqRef.current) return;
        inFlightBaseRef.current = '';
        loadedBaseRef.current = loaded.base;
        setActiveBase(loaded.base);
        setRecords(loaded.records);
        setEditionLabel(
          loaded.base === '/docs' ? 'WellTaut preview' : `WellTaut ${loaded.base.slice('/docs/'.length)}`,
        );
        const found = findSearchResults(loaded.records, inputRef.current?.value ?? '');
        if (pendingSubmitRef.current && found[0]) {
          pendingSubmitRef.current = false;
          navigateToResult(found[0], loaded.base);
          return;
        }
        pendingSubmitRef.current = false;
        setSelectedIndex(0);
        setStatus('');
      })
      .catch(() => {
        if (seq !== loadSeqRef.current) return;
        inFlightBaseRef.current = '';
        pendingSubmitRef.current = false;
        setStatus('Could not load the search index. Reopen search to try again or use the chapter list.');
      });
  };

  const lastOpenSignalRef = useRef(0);
  const handleDialogRef = (dialog: HTMLDialogElement | null) => {
    dialogRef.current = dialog;
    if (!dialog || openSignal === 0 || lastOpenSignalRef.current === openSignal) return;
    lastOpenSignalRef.current = openSignal;
    if (!dialog.open) {
      dialog.showModal();
    }
    inputRef.current?.select();
    const { base } = getActiveSearchTarget();
    setActiveBase(base);
    ensureLoaded(base);
  };

  const statusText = (() => {
    if (status) return status;
    if (!records) return '';
    if (!results.length) return 'No matches. Try a field name, method or error code.';
    const trimmed = query.trim();
    if (!trimmed) return 'Start here';
    return `${results.length === 24 ? 'Top 24' : results.length} ${results.length === 1 ? 'result' : 'results'}`;
  })();

  return (
    <dialog
      ref={handleDialogRef}
      id="search-dialog"
      aria-label="Search documentation"
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          dialogRef.current?.close();
        }
      }}
      onClose={() => {
        lastOpenSignalRef.current = 0;
        pendingSubmitRef.current = false;
        onClose();
      }}
    >
      <div className="query">
        <svg
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <input
          ref={inputRef}
          type="search"
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
          aria-label="Search documentation"
          aria-controls="results"
          role="combobox"
          aria-expanded="true"
          aria-autocomplete="list"
          aria-activedescendant={effectiveIndex >= 0 ? `result-${effectiveIndex}` : undefined}
          placeholder="Search guides, methods and errors"
          value={query}
          onChange={(event) => {
            pendingSubmitRef.current = false;
            setQuery(event.target.value);
            setSelectedIndex(0);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') {
              event.preventDefault();
              dialogRef.current?.close();
            } else if (event.key === 'Enter') {
              event.preventDefault();
              if (!records) {
                pendingSubmitRef.current = true;
              } else if (effectiveIndex >= 0 && results[effectiveIndex]) {
                navigateToResult(results[effectiveIndex], activeBase);
              }
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              if (!results.length) return;
              const delta = event.key === 'ArrowDown' ? 1 : -1;
              setSelectedIndex((prev) => (prev + delta + results.length) % results.length);
            }
          }}
        />
        <button type="button" className="tool" aria-label="Close search" onClick={() => dialogRef.current?.close()}>
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            aria-hidden="true"
          >
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
      <p role="status" className="search-status">
        {statusText}
      </p>
      <div id="results" role="listbox" aria-label="Results">
        {results.map((item, idx) => {
          const preview = excerpt(item.text, query);
          const trimmed = query.trim();
          const at = trimmed ? preview.toLowerCase().indexOf(trimmed.toLowerCase()) : -1;
          const href =
            activeBase +
            (item.slug === 'overview' ? '' : `/${item.slug}`) +
            (item.language ? `?lang=${item.language}` : '') +
            (item.anchor ? `#${item.anchor}` : '');
          return (
            <a
              key={`${item.slug}-${item.anchor}-${idx}`}
              id={`result-${idx}`}
              href={href}
              role="option"
              aria-selected={idx === effectiveIndex}
              tabIndex={-1}
              onClick={(event) => {
                event.preventDefault();
                navigateToResult(item, activeBase);
              }}
            >
              <strong>{item.section || item.title}</strong>
              <span>
                {item.section ? `${item.title} · ` : ''}
                {at >= 0 ? (
                  <>
                    {preview.slice(0, at)}
                    <mark>{preview.slice(at, at + trimmed.length)}</mark>
                    {preview.slice(at + trimmed.length)}
                  </>
                ) : (
                  preview
                )}
              </span>
            </a>
          );
        })}
      </div>
      <div className="search-hints">
        <span>{editionLabel || 'WellTaut docs'}</span>
        <span>Up / Down Select</span>
        <span>Enter Open</span>
        <span>Esc Close</span>
      </div>
    </dialog>
  );
}
