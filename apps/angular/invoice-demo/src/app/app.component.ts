import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { version as coreVersion } from '@welltaut/core/package.json';
import { filter } from 'rxjs';

import { GITHUB_URL } from '../../../../shared/docs-model';
import {
  FOOTER_SECTIONS,
  TAUTQUOTE_URL,
  applyDocumentMeta,
  resolveRouteMeta,
  syncThemeColorMeta,
} from '../../../../shared/site-meta';

const HOME_TITLE = 'WellTaut: Deterministic Rule Engine and Angular Demo';
const HOME_DESCRIPTION =
  'Interactive Angular Signal Forms demo of the WellTaut rule engine with nested collections, exact-decimal computed fields, validation, and undo and redo.';

@Component({
  selector: 'app-root',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterOutlet, RouterLink, RouterLinkActive],
  template: `
    <div class="min-h-screen flex flex-col bg-page">
      <!-- Header -->
      <header class="sticky top-0 z-50 bg-surface/90 backdrop-blur border-b border-line">
        <div
          class="mx-auto px-4 sm:px-6 lg:px-12 xl:px-24 2xl:px-32 min-h-14 py-2 sm:py-0 flex flex-wrap items-center justify-between gap-x-4 gap-y-2"
        >
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0">
            <a routerLink="/" class="inline-flex items-center gap-2.5 min-w-0 text-foreground hover:opacity-90">
              <div class="w-8 h-8 shrink-0 rounded-lg bg-logo text-on-brand flex items-center justify-center">
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="16"
                  height="16"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  stroke-width="2"
                  aria-hidden="true"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d="M9 7h6m0 10v-3m-3 3h.01M9 17h.01M9 14h.01M12 14h.01M15 11h.01M12 11h.01M9 11h.01M7 21h10a2 2 0 002-2V5a2 2 0 00-2-2H7a2 2 0 00-2 2v14a2 2 0 002 2z"
                  />
                </svg>
              </div>
              <span class="text-sm font-semibold text-foreground whitespace-nowrap">WellTaut Invoice Demo</span>
            </a>
            <nav aria-label="Primary navigation" class="flex items-center gap-1 sm:ml-2">
              <a
                data-cy="view-demo"
                routerLink="/"
                routerLinkActive="border-brand text-foreground"
                [routerLinkActiveOptions]="{ exact: true }"
                class="inline-flex h-7 items-center border-b-2 border-transparent px-2 text-xs font-medium text-muted transition-colors hover:text-foreground"
              >
                Demo
              </a>
              <a
                data-cy="view-playground"
                routerLink="/playground"
                routerLinkActive="border-brand text-foreground"
                class="inline-flex h-7 items-center border-b-2 border-transparent px-2 text-xs font-medium text-muted transition-colors hover:text-foreground"
              >
                Playground
              </a>
              <a
                data-cy="view-docs"
                routerLink="/docs"
                routerLinkActive="border-brand text-foreground"
                class="inline-flex h-7 items-center border-b-2 border-transparent px-2 text-xs font-medium text-muted transition-colors hover:text-foreground"
              >
                Docs
              </a>
            </nav>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <a
              data-cy="github-link"
              [href]="githubUrl"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="View WellTaut on GitHub"
              title="View WellTaut on GitHub"
              class="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted hover:text-foreground hover:bg-surface-hover transition-colors"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                <path
                  d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"
                />
              </svg>
              <span class="hidden sm:inline">GitHub</span>
            </a>
            <button
              type="button"
              data-cy="theme-toggle"
              (click)="toggleDark()"
              class="p-2 rounded-md text-muted hover:text-foreground hover:bg-surface-hover transition-colors"
              [attr.aria-label]="isDark() ? 'Switch to light mode' : 'Switch to dark mode'"
              [title]="isDark() ? 'Switch to light mode' : 'Switch to dark mode'"
            >
              @if (isDark()) {
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="16"
                  height="16"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  stroke-width="2"
                  aria-hidden="true"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"
                  />
                </svg>
              } @else {
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="16"
                  height="16"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  stroke-width="2"
                  aria-hidden="true"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"
                  />
                </svg>
              }
            </button>
          </div>
        </div>
      </header>

      <!-- Main Content -->
      <main class="flex-1 mx-auto w-full px-4 sm:px-6 lg:px-12 xl:px-24 2xl:px-32 py-8">
        <router-outlet />
      </main>

      <!-- Footer -->
      <footer class="border-t border-line bg-surface">
        <div class="mx-auto px-4 sm:px-6 lg:px-12 xl:px-24 2xl:px-32 py-10">
          <div class="grid grid-cols-1 gap-8 md:grid-cols-[minmax(0,1.4fr)_repeat(3,minmax(0,1fr))]">
            <div class="space-y-3">
              <div class="flex items-center gap-2.5">
                <div class="w-7 h-7 shrink-0 rounded-md bg-logo text-on-brand flex items-center justify-center">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="14"
                    height="14"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    stroke-width="2"
                    aria-hidden="true"
                  >
                    <path
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      d="M9 7h6m0 10v-3m-3 3h.01M9 17h.01M9 14h.01M12 14h.01M15 11h.01M12 11h.01M9 11h.01M7 21h10a2 2 0 002-2V5a2 2 0 00-2-2H7a2 2 0 00-2 2v14a2 2 0 002 2z"
                    />
                  </svg>
                </div>
                <span class="text-sm font-semibold text-foreground">WellTaut</span>
              </div>
              <p class="max-w-xs text-xs leading-relaxed text-muted">
                Deterministic rule and exact-decimal computation engine for schema-driven forms in Angular and React.
              </p>
              <a
                [href]="tautQuoteUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="inline-flex items-center gap-1 rounded-md border border-line bg-inset px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-line-hover hover:bg-surface-hover"
              >
                Try TautQuote CPQ demo
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="12"
                  height="12"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  stroke-width="2"
                  aria-hidden="true"
                >
                  <path stroke-linecap="round" stroke-linejoin="round" d="M14 5h5v5M19 5l-9 9" />
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d="M10 6H6a1 1 0 00-1 1v11a1 1 0 001 1h11a1 1 0 001-1v-4"
                  />
                </svg>
              </a>
            </div>

            @for (section of footerSections; track section.heading) {
              <div>
                <h2 class="text-xs font-semibold uppercase tracking-wide text-muted">{{ section.heading }}</h2>
                <ul class="mt-3 space-y-2">
                  @for (link of section.links; track link.href) {
                    <li>
                      @if (link.external) {
                        <a
                          [href]="link.href"
                          [attr.target]="isHttp(link.href) ? '_blank' : null"
                          [attr.rel]="isHttp(link.href) ? 'noopener noreferrer' : null"
                          class="inline-flex items-center gap-1 text-xs text-dim transition-colors hover:text-foreground"
                        >
                          {{ link.label }}
                          @if (isHttp(link.href)) {
                            <svg
                              xmlns="http://www.w3.org/2000/svg"
                              width="11"
                              height="11"
                              fill="none"
                              viewBox="0 0 24 24"
                              stroke="currentColor"
                              stroke-width="2"
                              class="text-muted"
                              aria-hidden="true"
                            >
                              <path stroke-linecap="round" stroke-linejoin="round" d="M14 5h5v5M19 5l-9 9" />
                              <path
                                stroke-linecap="round"
                                stroke-linejoin="round"
                                d="M10 6H6a1 1 0 00-1 1v11a1 1 0 001 1h11a1 1 0 001-1v-4"
                              />
                            </svg>
                          }
                        </a>
                      } @else {
                        <a [routerLink]="link.href" class="text-xs text-dim transition-colors hover:text-foreground">
                          {{ link.label }}
                        </a>
                      }
                    </li>
                  }
                </ul>
              </div>
            }
          </div>

          <div
            class="mt-8 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-5 text-xs text-muted"
          >
            <span>Built with WellTaut Angular &middot; {{ currentYear }} &middot; MIT License</span>
            <span class="font-mono">v{{ coreVersion }}</span>
          </div>
        </div>
      </footer>
    </div>
  `,
})
export class AppComponent {
  private readonly router = inject(Router);
  readonly coreVersion = coreVersion;
  readonly githubUrl = GITHUB_URL;
  readonly tautQuoteUrl = TAUTQUOTE_URL;
  readonly footerSections = FOOTER_SECTIONS;
  readonly currentYear = new Date().getFullYear();
  readonly isDark = signal(typeof document !== 'undefined' && document.documentElement.classList.contains('dark'));

  constructor() {
    syncThemeColorMeta();
    if (typeof location !== 'undefined') {
      applyDocumentMeta(resolveRouteMeta(location.pathname, HOME_TITLE, HOME_DESCRIPTION));
    }
    this.router.events
      .pipe(
        filter((event): event is NavigationEnd => event instanceof NavigationEnd),
        takeUntilDestroyed(),
      )
      .subscribe((event) => {
        const pathname = event.urlAfterRedirects.split(/[?#]/)[0] ?? '/';
        applyDocumentMeta(resolveRouteMeta(pathname, HOME_TITLE, HOME_DESCRIPTION));
      });
  }

  isHttp(href: string): boolean {
    return href.startsWith('http');
  }

  toggleDark(): void {
    const html = document.documentElement;
    const next = html.classList.toggle('dark');
    this.isDark.set(next);
    syncThemeColorMeta();
    try {
      localStorage.setItem('theme', next ? 'dark' : 'light');
    } catch {
      /* ignore storage failures */
    }
  }
}
