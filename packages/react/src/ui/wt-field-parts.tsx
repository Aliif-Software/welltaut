import type { CSSProperties } from 'react';

export const fieldStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--wt-field-gap, 4px)',
  marginBottom: 'var(--wt-field-margin-bottom, 12px)',
};

export const inputStyle: CSSProperties = {
  padding: 'var(--wt-input-padding, 8px 10px)',
  borderRadius: 'var(--wt-input-radius, 6px)',
  border: '1px solid var(--wt-color-line, ButtonBorder)',
  backgroundColor: 'var(--wt-color-surface, Field)',
  color: 'var(--wt-color-foreground, FieldText)',
  fontSize: 14,
};

export const errorStyle: CSSProperties = {
  color: 'var(--wt-color-danger, currentColor)',
  fontSize: 12,
  margin: 0,
};

export const hintStyle: CSSProperties = {
  color: 'var(--wt-color-dim, GrayText)',
  fontSize: 12,
  margin: 0,
};

export function RequiredMark() {
  return (
    <span style={{ color: 'var(--wt-color-danger, currentColor)' }} aria-hidden="true">
      {' '}
      *
    </span>
  );
}

/** Standard field label with the required indicator. */
export function FieldLabel({ label, required }: { label?: string | undefined; required: boolean }) {
  if (!label) return null;
  return (
    <span style={{ fontSize: 13, color: 'var(--wt-color-dim, GrayText)' }}>
      {label}
      {required ? <RequiredMark /> : null}
    </span>
  );
}

export function FieldError({ id, message }: { id: string; message: string }) {
  return (
    <p id={id} role="alert" style={errorStyle}>
      {message}
    </p>
  );
}

export function FieldHint({ id, message }: { id: string; message: string }) {
  return (
    <p id={id} style={hintStyle}>
      {message}
    </p>
  );
}
