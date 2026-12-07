/** Regex that matches a bracketed array index anywhere in a path, e.g. "[0]" in "items[0].qty" */
export const ARRAY_INDEX_REGEX = /\[(\d+)\]/;

export enum WtFieldType {
  Text = 'text',
  Number = 'number',
  Email = 'email',
  Date = 'date',
  Computed = 'computed',
  Select = 'select',
  Textarea = 'textarea',
  Checkbox = 'checkbox',
  Radio = 'radio',
  Object = 'object',
  Collection = 'collection',
}

export enum WtValidationRule {
  Required = 'required',
  RequiredTrue = 'requiredTrue',
  Email = 'email',
}

export const WtDraftErrorKind = 'wtDraft';
