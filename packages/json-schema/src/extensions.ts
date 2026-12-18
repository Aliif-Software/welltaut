import {
  FieldMetadataKey,
  HiddenValueBehavior,
  PrecisionMode,
  type FieldValidationRule,
  type StructuredData,
  type StructuredValue,
  type WtField,
} from '@welltaut/core';

import type { Node, Use } from './graph';
import { child, fail, invalid, type Site } from './issue';
import { compare, object } from './json';
import { Limit } from './limits';
import { addBound, bounds } from './numbers';
import type { JsonSchemaAnnotations } from './types';

export const extension = 'x-welltaut';
const { Rule, Visibility, Precision, Validations } = FieldMetadataKey;

function members(
  value: unknown,
  key: string,
  site: Site,
  allowed: readonly string[],
): StructuredData {
  if (!object(value)) fail('extension', key, site);
  for (const name of Object.keys(value).sort(compare)) {
    if (!allowed.includes(name)) invalid('extension', name, site);
  }
  return value;
}

function nonblank(data: StructuredData, key: string, site: Site): string {
  const value = data[key];
  if (value === undefined) fail('extension', key, site);
  if (typeof value !== 'string' || !value.trim()) invalid('extension', key, site);
  if (key === Rule && value.length > Limit.expression) invalid('limit', key, site);
  return value;
}

function validation(data: unknown, site: Site): FieldValidationRule {
  const entry = members(data, Validations, site, ['message', Rule, 'severity']);
  const message = nonblank(entry, 'message', site);
  const rule = nonblank(entry, Rule, site);
  const { severity } = entry;
  if (severity !== undefined && severity !== 'error' && severity !== 'warning')
    invalid('extension', 'severity', site);
  return Object.freeze(severity ? { message, rule, severity } : { message, rule });
}

export function extensions(node: Node, field: WtField): JsonSchemaAnnotations['ui'] {
  const site = child(node.site, extension);
  const data = members(node.data[extension], extension, site, [
    Precision,
    Rule,
    Visibility,
    Validations,
    'ui',
  ]);
  let ui: JsonSchemaAnnotations['ui'];
  for (const key of Object.keys(data).sort(compare)) {
    const at = child(site, key);
    const value = data[key];
    switch (key) {
      case Precision: {
        const spec = members(value, key, at, ['mode', 'integer', ...bounds]);
        if (spec.mode === undefined) fail('extension', 'mode', at);
        if (spec.mode !== PrecisionMode.Decimal) invalid('precision', 'mode', at);
        if (spec.integer !== undefined && typeof spec.integer !== 'boolean')
          invalid('extension', 'integer', at);
        node.numbers = { decimal: true, integer: spec.integer === true, tests: new Map() };
        for (const name of bounds) addBound(node.numbers, spec, at, name);
        field.precision = PrecisionMode.Decimal;
        break;
      }
      case Rule:
        field.rule = nonblank(data, key, site);
        node.outputUnits += field.rule.length;
        break;
      case Visibility: {
        const spec = members(value, key, at, ['onHide', Rule]);
        const { onHide } = spec;
        if (onHide === undefined) fail('extension', 'onHide', at);
        if (
          onHide !== HiddenValueBehavior.Omit &&
          onHide !== HiddenValueBehavior.Preserve &&
          onHide !== HiddenValueBehavior.Reset
        )
          invalid('extension', 'onHide', at);
        const rule = nonblank(spec, Rule, at);
        node.outputUnits += rule.length;
        field.visibility = Object.freeze({ rule, onHide });
        break;
      }
      case Validations: {
        if (!Array.isArray(value)) fail('extension', key, at);
        if (value.length > Limit.validations) fail('limit', key, at);
        const validations = value.map((entry: unknown, index) =>
          validation(entry, child(at, index)),
        );
        for (const entry of validations)
          node.outputUnits += entry.rule.length + entry.message.length;
        Object.freeze(validations);
        field.validations = validations;
        break;
      }
      case 'ui': {
        const spec = members(value, key, at, ['label', 'hint', 'placeholder']);
        for (const name of Object.keys(spec).sort(compare)) {
          if (typeof spec[name] !== 'string') invalid('extension', name, at);
        }
        ui = spec;
      }
    }
  }
  return ui;
}

export function interactions({ node, site }: Use, required: boolean) {
  const field = node.field;
  if (!field) return;
  const at = child(site, extension);
  if (field.precision === PrecisionMode.Decimal && node.kind !== 'string')
    invalid('conflict', Precision, at);
  if (field.rule) {
    if (node.data.default !== undefined) invalid('conflict', 'default', site);
    if (node.data.readOnly === false) invalid('conflict', 'readOnly', site);
    if (required) invalid('conflict', Rule, at);
  }
  const policy = field.visibility?.onHide;
  if (
    (required && policy === HiddenValueBehavior.Omit) ||
    (policy === HiddenValueBehavior.Reset && (!node.nullable || field.rule))
  )
    invalid('conflict', 'onHide', child(at, Visibility));
}

// Count a detached annotation exactly once in the source, then charge the
// cached size for every expanded occurrence, including reused defaults.
export function annotationUnits(value: StructuredValue): number {
  if (typeof value === 'string') return value.length;
  if (value === null || typeof value !== 'object') return 0;
  let units = 0;
  if (object(value)) {
    for (const [key, entry] of Object.entries(value)) units += key.length + annotationUnits(entry);
  } else for (const item of value) units += annotationUnits(item);
  return units;
}
