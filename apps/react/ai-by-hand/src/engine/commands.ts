import { CommandType, CommandOrigin } from 'welltaut';

export const set = (path: string, payload: number | string | null) => ({
  type: CommandType.SetValue,
  path,
  payload: payload === null ? null : String(payload),
  origin: CommandOrigin.User,
});
