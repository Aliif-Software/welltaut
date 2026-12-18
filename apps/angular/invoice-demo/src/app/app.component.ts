import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { version as coreVersion } from '@welltaut/core/package.json';

@Component({
  selector: 'app-root',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterOutlet, RouterLink, RouterLinkActive],
  template: `
    <div class="min-h-screen flex flex-col bg-page">
      <!-- Header -->
      <header class="sticky top-0 z-50 bg-surface/80 backdrop-blur border-b border-line">
        <div
          class="mx-auto px-4 sm:px-6 lg:px-12 xl:px-24 2xl:px-32 h-14 flex items-center justify-between"
        >
          <div class="flex items-center gap-3">
            <div class="w-8 h-8 rounded-lg bg-brand text-on-brand flex items-center justify-center">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="2"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M9 7h6m0 10v-3m-3 3h.01M9 17h.01M9 14h.01M12 14h.01M15 11h.01M12 11h.01M9 11h.01M7 21h10a2 2 0 002-2V5a2 2 0 00-2-2H7a2 2 0 00-2 2v14a2 2 0 002 2z"
                />
              </svg>
            </div>
            <span class="text-sm font-semibold text-foreground">WellTaut Invoice Demo</span>
            <nav class="ml-3 flex items-center gap-1">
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
          <button
            data-cy="theme-toggle"
            (click)="toggleDark()"
            class="p-2 rounded-md text-muted hover:text-foreground hover:bg-surface-hover transition-colors"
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
      </header>

      <!-- Main Content -->
      <main class="flex-1 mx-auto w-full px-4 sm:px-6 lg:px-12 xl:px-24 2xl:px-32 py-8">
        <router-outlet />
      </main>

      <!-- Footer -->
      <footer class="border-t border-line bg-surface">
        <div
          class="mx-auto px-4 sm:px-6 lg:px-12 xl:px-24 2xl:px-32 h-12 flex items-center justify-between"
        >
          <span class="text-xs text-muted"
            >Built with WellTaut Angular &middot; {{ currentYear }} &middot; MIT License</span
          >
          <span class="text-xs font-mono text-muted">v{{ coreVersion }}</span>
        </div>
      </footer>
    </div>
  `,
})
export class AppComponent {
  readonly coreVersion = coreVersion;
  readonly currentYear = new Date().getFullYear();
  readonly isDark = signal(
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark'),
  );

  toggleDark(): void {
    const html = document.documentElement;
    const next = html.classList.toggle('dark');
    this.isDark.set(next);
    try {
      localStorage.setItem('theme', next ? 'dark' : 'light');
    } catch {
      /* ignore storage failures */
    }
  }
}
