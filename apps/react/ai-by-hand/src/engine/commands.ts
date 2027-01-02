import { CommandType, CommandOrigin } from 'welltaut';

export const set = (path: string, payload: number | string) => ({
  type: CommandType.SetValue,
  path,
  payload: String(payload),
  origin: CommandOrigin.User,
});
