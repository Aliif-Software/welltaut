import { WtProtocolError } from './errors.mts';
import type { Command, Session, SessionResult } from './protocol.mjs';

export const structuredContext = Symbol.for('welltaut.blood.structuredContext.v1');
export const importDocument = Symbol.for('welltaut.blood.importDocument.v1');

export function request<C extends Command>(session: Session, command: C): Extract<SessionResult<C>, { ok: true }> {
  return accepted(command, session.execute(command));
}

export function accepted<C extends Command>(
  command: C,
  result: SessionResult<C>,
): Extract<SessionResult<C>, { ok: true }> {
  if (!result.ok) {
    if (result.details) throw new WtProtocolError(result.code, '', result.message ?? result.code, result.details);
    if (result.message) {
      const { code, path, reason, message } = result;
      const operation =
        reason?.startsWith('position') && !('compile' in command) ? { operation: 'PATCH_METADATA' } : {};
      throw new WtProtocolError(code, '', message, { path, reason, ...operation });
    }
    let message = result.code;
    if ('transitionPlan' in command && result.code === 'WT_INVALID_COMMAND')
      message = 'Invalid transition ' + (result.reason ?? 'source');
    if (result.code === 'WT_ENGINE_NOT_COMPILED') message = 'Engine not compiled';
    else if (result.code === 'COMPILE_INVALID_METADATA' && ('batch' in command || 'preview' in command))
      message = 'Invalid PATCH_METADATA';
    throw new WtProtocolError(
      result.code,
      result.path,
      message,
      result.reason ? { reason: result.reason, path: result.path } : undefined,
    );
  }
  return result as Extract<SessionResult<C>, { ok: true }>;
}
