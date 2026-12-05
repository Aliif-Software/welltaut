import { Directive, computed, inject, input } from '@angular/core';

import { WtEngineService } from '../services/wt-engine.service';

/**
 * Attribute directive that conditionally shows/hides elements based on WellTaut engine visibility
 * rules using declarative host bindings and computed signals (no imperative effect() or
 * Renderer2).
 *
 * Usage: `<div [wtVisibility]="'discountRate'">...</div>`
 */
@Directive({
  selector: '[wtVisibility]',
  standalone: true,
  host: {
    '[style.display]': 'displayStyle()',
    '[attr.aria-hidden]': 'ariaHidden()',
  },
})
export class WtVisibilityDirective {
  readonly fieldPath = input.required<string>({ alias: 'wtVisibility' });

  private readonly engineService = inject(WtEngineService);

  readonly isVisible = computed<boolean>(() => {
    const path = this.fieldPath();
    this.engineService.version();
    if (!this.engineService.isCompiled()) return true;
    try {
      return this.engineService.isFieldVisible(path);
    } catch {
      return true;
    }
  });

  readonly displayStyle = computed<string | null>(() => (this.isVisible() ? null : 'none'));
  readonly ariaHidden = computed<string | null>(() => (this.isVisible() ? null : 'true'));
}
