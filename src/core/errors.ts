import type { PusherChannelError, PusherChannelErrorCode } from "../types.js";

export function channelError(
  code: PusherChannelErrorCode,
  message: string,
  extra: { status?: number; pusherCode?: number } = {},
): PusherChannelError {
  const error: PusherChannelError = { code, message };
  if (extra.status !== undefined) error.status = extra.status;
  if (extra.pusherCode !== undefined) error.pusherCode = extra.pusherCode;
  return error;
}

export function messageOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

/**
 * Normalise what `pusher-js` emits as a connection `error`. Server-sent errors
 * arrive as `{ type, data: { code, message } }`, and close-code errors nest
 * the same shape one level down as `{ type, error: { data } }`.
 */
export function fromConnectionError(raw: any): PusherChannelError {
  const data = raw?.data ?? raw?.error?.data;
  const pusherCode = typeof data?.code === "number" ? data.code : undefined;
  const message =
    typeof data?.message === "string" && data.message !== ""
      ? data.message
      : "The connection reported an error.";
  return channelError("PUSHER_CHANNEL_CONNECTION_ERROR", message, { pusherCode });
}
