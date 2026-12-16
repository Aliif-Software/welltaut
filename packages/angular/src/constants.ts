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
