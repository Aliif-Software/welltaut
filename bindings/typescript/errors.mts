const protocolBrand = Symbol.for('welltaut.error.protocol.v1');

export class WtProtocolError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean {
    return (
      Function.prototype[Symbol.hasInstance].call(this, value) ||
      (this === WtProtocolError && typeof value === 'object' && value !== null && protocolBrand in value)
    );
  }
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;
  constructor(code: string, path = '', message = code, details?: Record<string, unknown>) {
    super(path ? `${message} at "${path}"` : message);
    this.name = 'WtProtocolError';
    this.code = code;
    this.details = details ?? { path };
    Object.defineProperty(this, protocolBrand, { value: true });
  }
}
