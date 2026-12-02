export const ERROR_PREFIX = "[@csbc-dev/pusher-channel]";

export function raiseError(message: string): never {
  throw new Error(`${ERROR_PREFIX} ${message}`);
}
