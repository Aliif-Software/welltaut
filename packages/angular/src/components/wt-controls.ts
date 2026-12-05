import type { Type } from '@angular/core';

import { WtFieldType } from '../constants';
import { WtCheckboxControlComponent } from './wt-checkbox-control.component';
import { WtComputedControlComponent } from './wt-computed-control.component';
import { WtNumberControlComponent } from './wt-number-control.component';
import { WtRadioControlComponent } from './wt-radio-control.component';
import { WtSelectControlComponent } from './wt-select-control.component';
import { WtTextControlComponent } from './wt-text-control.component';
import { WtTextareaControlComponent } from './wt-textarea-control.component';

/** Built-in renderer components keyed by field type or custom renderer name. */
export const DEFAULT_WT_FIELD_RENDERERS: Record<string, Type<unknown>> = {
  [WtFieldType.Text]: WtTextControlComponent,
  [WtFieldType.Email]: WtTextControlComponent,
  [WtFieldType.Date]: WtTextControlComponent,
  [WtFieldType.Number]: WtNumberControlComponent,
  [WtFieldType.Textarea]: WtTextareaControlComponent,
  [WtFieldType.Select]: WtSelectControlComponent,
  [WtFieldType.Checkbox]: WtCheckboxControlComponent,
  [WtFieldType.Radio]: WtRadioControlComponent,
  [WtFieldType.Computed]: WtComputedControlComponent,
};
