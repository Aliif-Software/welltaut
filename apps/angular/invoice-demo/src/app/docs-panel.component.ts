import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';

import { docsGroups, docsPages, sectionId } from '../../../../shared/docs-content';
import { prefersReducedMotion } from '../../../../shared/site-meta';

@Component({
  selector: 'app-docs-panel',
  standalone: true,
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="w-full pb-12">
      <details class="mb-6 rounded-lg border border-line bg-surface lg:hidden">
        <summary class="cursor-pointer px-4 py-3 text-sm font-medium text-foreground">Documentation menu</summary>
        <nav class="grid grid-cols-2 gap-4 border-t border-line p-4">
          @for (group of groups; track group.name) {
            <div>
              <p class="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">
                {{ group.name }}
              </p>
              <ul class="space-y-1">
                @for (item of group.pages; track item.slug) {
                  <li>
                    <a
                      [routerLink]="['/docs', item.slug]"
                      [attr.aria-current]="item.slug === page().slug ? 'page' : null"
                      [class]="
                        item.slug === page().slug
                          ? 'block rounded-md bg-surface-hover px-2 py-1 text-xs leading-5 font-semibold text-foreground shadow-[inset_2px_0_0_var(--color-brand)] transition-colors'
                          : 'block rounded-md px-2 py-1 text-xs leading-5 text-dim transition-colors hover:bg-surface-hover hover:text-foreground'
                      "
                      >{{ item.title }}</a
                    >
                  </li>
                }
              </ul>
            </div>
          }
        </nav>
      </details>

      <div class="grid grid-cols-1 gap-10 lg:grid-cols-[180px_minmax(0,1fr)] xl:grid-cols-[180px_minmax(0,1fr)_200px]">
        <aside class="hidden lg:block">
          <div class="sticky top-20">
            @for (group of groups; track group.name) {
              <div class="mb-6">
                <p class="mb-2 px-2 text-xs font-semibold uppercase tracking-wide text-muted">
                  {{ group.name }}
                </p>
                <ul class="space-y-1">
                  @for (item of group.pages; track item.slug) {
                    <li>
                      <a
                        [attr.data-cy]="'docs-nav-' + item.slug"
                        [routerLink]="['/docs', item.slug]"
                        [attr.aria-current]="item.slug === page().slug ? 'page' : null"
                        [class]="
                          item.slug === page().slug
                            ? 'block rounded-md bg-surface-hover px-2 py-1 text-xs leading-5 font-semibold text-foreground shadow-[inset_2px_0_0_var(--color-brand)] transition-colors'
                            : 'block rounded-md px-2 py-1 text-xs leading-5 text-dim transition-colors hover:bg-surface-hover hover:text-foreground'
                        "
                        >{{ item.title }}</a
                      >
                    </li>
                  }
                </ul>
              </div>
            }
          </div>
        </aside>

        <article class="min-w-0 max-w-3xl">
          @if (isUnknownSlug()) {
            <p role="status" class="mb-6 rounded-lg border border-line bg-surface px-4 py-3 text-xs text-dim">
              No documentation page found for <code class="font-mono text-foreground">{{ rawSlug() }}</code>. Showing
              Overview instead.
            </p>
          }

          <header class="mb-8 border-b border-line pb-6">
            <p class="text-xs font-semibold uppercase tracking-wide text-muted">
              {{ page().group }}
            </p>
            <h1 class="mt-1 text-2xl font-semibold tracking-tight text-foreground">
              {{ page().title }}
            </h1>
            <p class="mt-2 text-sm text-muted">{{ page().summary }}</p>
          </header>

          <div class="space-y-10">
            @for (section of page().sections; track section.title) {
              <section [attr.id]="sectionId(section.title)" class="scroll-mt-20 space-y-3">
                <h2 class="text-lg font-semibold tracking-tight text-foreground">
                  {{ section.title }}
                </h2>

                @for (paragraph of section.paragraphs; track $index) {
                  <p class="text-sm leading-relaxed text-dim">{{ paragraph }}</p>
                }

                @if (section.bullets) {
                  <ul class="list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-dim">
                    @for (item of section.bullets; track $index) {
                      <li>{{ item }}</li>
                    }
                  </ul>
                }

                @if (section.table) {
                  <div class="overflow-x-auto rounded-lg border border-line">
                    <table class="w-full text-sm">
                      <thead class="bg-surface-hover text-left text-xs uppercase tracking-wide text-muted">
                        <tr>
                          @for (column of section.table.columns; track $index) {
                            <th class="px-3 py-2 font-semibold">{{ column }}</th>
                          }
                        </tr>
                      </thead>
                      <tbody class="divide-y divide-line">
                        @for (row of section.table.rows; track $index) {
                          <tr>
                            @for (cell of row; track $index) {
                              <td
                                class="px-3 py-2 align-top text-dim"
                                [class.font-mono]="$index === 0"
                                [class.whitespace-nowrap]="$index === 0"
                              >
                                {{ cell }}
                              </td>
                            }
                          </tr>
                        }
                      </tbody>
                    </table>
                  </div>
                }

                @if (section.code) {
                  <pre
                    class="overflow-x-auto rounded-lg border border-line bg-surface p-4 text-xs leading-relaxed text-foreground"
                  ><code>{{ section.code }}</code></pre>
                }

                @if (section.links) {
                  <ul class="grid gap-2 sm:grid-cols-2">
                    @for (link of section.links; track link.href) {
                      <li>
                        @if (isNativeLink(link.href)) {
                          <a
                            [href]="link.href"
                            [attr.target]="isHttp(link.href) ? '_blank' : null"
                            [attr.rel]="isHttp(link.href) ? 'noopener noreferrer' : null"
                            class="block h-full rounded-lg border border-line bg-surface p-3 transition-colors hover:border-line-hover hover:bg-surface-hover"
                          >
                            <span class="flex items-center gap-1 font-medium text-foreground">
                              {{ link.label }}
                              @if (isHttp(link.href)) {
                                <svg
                                  xmlns="http://www.w3.org/2000/svg"
                                  width="12"
                                  height="12"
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
                            </span>
                            @if (link.description) {
                              <span class="mt-1 block text-xs text-muted">{{ link.description }}</span>
                            }
                          </a>
                        } @else {
                          <a
                            [routerLink]="link.href"
                            class="block h-full rounded-lg border border-line bg-surface p-3 transition-colors hover:border-line-hover hover:bg-surface-hover"
                          >
                            <span class="flex items-center gap-1 font-medium text-foreground">
                              {{ link.label }} <span aria-hidden="true">→</span>
                            </span>
                            @if (link.description) {
                              <span class="mt-1 block text-xs text-muted">{{ link.description }}</span>
                            }
                          </a>
                        }
                      </li>
                    }
                  </ul>
                }
              </section>
            }
          </div>

          <nav class="mt-12 flex items-stretch justify-between gap-4 border-t border-line pt-6">
            @if (previousPage(); as previous) {
              <a
                [routerLink]="['/docs', previous.slug]"
                class="block h-full rounded-lg border border-line bg-surface p-3 transition-colors hover:border-line-hover hover:bg-surface-hover w-1/2"
              >
                <span class="text-xs text-muted">Previous</span>
                <span class="mt-1 block text-sm font-medium text-foreground"> ← {{ previous.title }} </span>
              </a>
            } @else {
              <span class="w-1/2"></span>
            }
            @if (nextPage(); as next) {
              <a
                [routerLink]="['/docs', next.slug]"
                class="block h-full rounded-lg border border-line bg-surface p-3 transition-colors hover:border-line-hover hover:bg-surface-hover w-1/2 text-right"
              >
                <span class="text-xs text-muted">Next</span>
                <span class="mt-1 block text-sm font-medium text-foreground"> {{ next.title }} → </span>
              </a>
            }
          </nav>
        </article>

        <aside class="hidden xl:block">
          <div class="sticky top-20 border-l border-line pl-4">
            <p class="mb-3 text-xs font-semibold uppercase tracking-wide text-muted">On this page</p>
            <ul class="space-y-2">
              @for (section of page().sections; track section.title) {
                <li>
                  <a
                    [attr.aria-current]="activeSection() === sectionId(section.title) ? 'location' : null"
                    [class]="
                      activeSection() === sectionId(section.title)
                        ? '-ml-[17px] block border-l-2 border-brand pl-[15px] text-xs leading-5 font-semibold text-foreground'
                        : 'block text-xs leading-5 text-dim hover:text-foreground'
                    "
                    [attr.href]="'#' + sectionId(section.title)"
                    (click)="scrollTo($event, section.title)"
                  >
                    {{ section.title }}
                  </a>
                </li>
              }
            </ul>
          </div>
        </aside>
      </div>
    </div>
  `,
})
export class DocsPanelComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly params = toSignal(this.route.paramMap, {
    initialValue: this.route.snapshot.paramMap,
  });

  private readonly fallbackPage = docsPages[0] ?? {
    slug: 'overview',
    group: '',
    title: 'Overview',
    summary: '',
    sections: [],
  };

  readonly rawSlug = computed(() => this.params().get('page'));
  readonly pageSlug = computed(() => this.rawSlug() ?? 'overview');
  readonly matchedPage = computed(() => docsPages.find((item) => item.slug === this.pageSlug()));
  readonly isUnknownSlug = computed(() => this.rawSlug() !== null && !this.matchedPage());
  readonly page = computed(() => this.matchedPage() ?? this.fallbackPage);
  readonly activeSection = signal<string>('');
  readonly previousPage = computed(() => {
    const index = docsPages.indexOf(this.page());
    return index > 0 ? (docsPages[index - 1] ?? null) : null;
  });
  readonly nextPage = computed(() => {
    const index = docsPages.indexOf(this.page());
    return index >= 0 && index < docsPages.length - 1 ? (docsPages[index + 1] ?? null) : null;
  });
  readonly groups = docsGroups.map((name) => ({
    name,
    pages: docsPages.filter((item) => item.group === name),
  }));
  readonly sectionId = sectionId;

  constructor() {
    effect((onCleanup) => {
      const current = this.page();
      const firstId = current.sections[0] ? sectionId(current.sections[0].title) : '';
      this.activeSection.set(firstId);
      if (typeof IntersectionObserver === 'undefined' || typeof document === 'undefined') {
        return;
      }
      const ids = current.sections.map((section) => sectionId(section.title));
      const observer = new IntersectionObserver(
        (entries) => {
          const visible = entries
            .filter((entry) => entry.isIntersecting)
            .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
          const top = visible[0]?.target.id;
          if (top) {
            this.activeSection.set(top);
          }
        },
        { rootMargin: '-15% 0px -70% 0px', threshold: 0 },
      );
      const timer = window.setTimeout(() => {
        for (const id of ids) {
          const el = document.getElementById(id);
          if (el) observer.observe(el);
        }
      }, 0);
      onCleanup(() => {
        window.clearTimeout(timer);
        observer.disconnect();
      });
    });
  }

  isHttp(href: string): boolean {
    return href.startsWith('http');
  }

  isNativeLink(href: string): boolean {
    return href.startsWith('http') || href.endsWith('.txt');
  }

  scrollTo(event: Event, title: string): void {
    event.preventDefault();
    const id = sectionId(title);
    this.activeSection.set(id);
    document.getElementById(id)?.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      block: 'start',
    });
    history.replaceState(null, '', `${location.pathname}#${id}`);
  }
}
