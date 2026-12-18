import {
  AfterViewInit,
  Directive,
  ElementRef,
  OnChanges,
  OnDestroy,
  inject,
  input,
} from '@angular/core';

import { WtFormService } from '../services/wt-form.service';

/**
 * Registers a primary focusable DOM element with the enclosing `WtFormService` focus controller.
 * Custom control renderers can attach `[wtFocusTarget]="fieldName()"` to participate in
 * `requestFocus(path)`.
 */
@Directive({
  selector: '[wtFocusTarget]',
  standalone: true,
})
export class WtFocusTargetDirective implements AfterViewInit, OnChanges, OnDestroy {
  readonly wtFocusTarget = input<string | null>(null);

  private readonly elementRef = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly formService = inject(WtFormService, { optional: true });
  private unregister: (() => void) | null = null;
  private initialized = false;

  ngAfterViewInit(): void {
    this.initialized = true;
    this.syncRegistration();
  }

  ngOnChanges(): void {
    if (this.initialized) this.syncRegistration();
  }

  ngOnDestroy(): void {
    this.unregister?.();
    this.unregister = null;
  }

  private syncRegistration(): void {
    this.unregister?.();
    this.unregister = null;
    const path = this.wtFocusTarget();
    if (!path || !this.formService) return;
    this.unregister = this.formService.registerFocusTarget(path, this.elementRef.nativeElement);
  }
}
