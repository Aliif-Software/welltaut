import {
  AfterViewInit,
  Directive,
  ElementRef,
  OnChanges,
  OnDestroy,
  inject,
  input,
} from '@angular/core';

import { PlaygroundEngineService } from './playground-engine.service';

/**
 * Registers a playground control's DOM element and field mount with `PlaygroundEngineService`'s
 * `WtFocusController` so `/playground` uses the real adapter focus contract.
 */
@Directive({
  selector: '[appPlaygroundFocusTarget]',
  standalone: true,
})
export class PlaygroundFocusTargetDirective implements AfterViewInit, OnChanges, OnDestroy {
  readonly appPlaygroundFocusTarget = input<string | null>(null);

  private readonly elementRef = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly engineService = inject(PlaygroundEngineService, { optional: true });
  private unregisterTarget: (() => void) | null = null;
  private unregisterMount: (() => void) | null = null;
  private initialized = false;

  ngAfterViewInit(): void {
    this.initialized = true;
    this.syncRegistration();
  }

  ngOnChanges(): void {
    if (this.initialized) this.syncRegistration();
  }

  ngOnDestroy(): void {
    this.clearRegistration();
  }

  private clearRegistration(): void {
    this.unregisterTarget?.();
    this.unregisterTarget = null;
    this.unregisterMount?.();
    this.unregisterMount = null;
  }

  private syncRegistration(): void {
    this.clearRegistration();
    const path = this.appPlaygroundFocusTarget();
    if (!path || !this.engineService) return;
    this.unregisterMount = this.engineService.registerFieldMount(path);
    this.unregisterTarget = this.engineService.registerFocusTarget(
      path,
      this.elementRef.nativeElement,
    );
  }
}
