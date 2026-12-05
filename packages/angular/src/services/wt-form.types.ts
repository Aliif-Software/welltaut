import type { FieldTree } from '@angular/forms/signals';

export type WtFormValue = string | number | boolean | null;
export type WtFormModel = Record<string, WtFormValue>;
export type WtSignalForm = FieldTree<WtFormModel>;
export type WtSignalField = FieldTree<WtFormValue, string>;
export type WtFormStatus = 'VALID' | 'INVALID' | 'PENDING' | 'DISABLED';
