export class WtProtocolError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean {
    return (
      Function.prototype[Symbol.hasInstance].call(this, value) ||
      (this === WtProtocolError &&
        value !== null &&
        typeof value === 'object' &&
        Symbol.for('welltaut.error.protocol.v1') in value)
    );
  }
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;
  constructor(code: string, path = '', message = code, details?: Record<string, unknown>) {
    super(path ? message + ' at "' + path + '"' : message);
    this.name = 'WtProtocolError';
    this.code = code;
    this.details = details ?? { path };
    Object.defineProperty(this, Symbol.for('welltaut.error.protocol.v1'), { value: true });
  }
}
