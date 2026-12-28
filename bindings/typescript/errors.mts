export class WtProtocolError extends Error {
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
