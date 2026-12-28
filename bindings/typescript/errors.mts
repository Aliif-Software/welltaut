export class WtProtocolError extends Error {
  readonly code: string;
  readonly details: { path: string };
  constructor(code: string, path = '', message = code) {
    super(path ? message + ' at "' + path + '"' : message);
    this.name = 'WtProtocolError';
    this.code = code;
    this.details = { path };
    Object.defineProperty(this, Symbol.for('welltaut.error.protocol.v1'), { value: true });
  }
}
