import { channelError, messageOf } from "./errors.js";
import type {
  ChannelAuthorizationParams,
  ChannelAuthorizationResult,
  PusherChannelError,
  PusherConnectionOptions,
} from "../types.js";

export const DEFAULT_AUTH_ENDPOINT = "/broadcasting/auth";
export const AUTH_TIMEOUT_MS = 10_000;

export type AuthorizationOutcome =
  | { ok: true; result: ChannelAuthorizationResult }
  | { ok: false; error: PusherChannelError };

/**
 * Obtain the subscription signature from the application server. Never
 * rejects. The response body is not copied into the error: it is produced by
 * the application and may contain details that should not reach bound UI.
 */
export async function authorizeChannel(
  params: ChannelAuthorizationParams,
  options: PusherConnectionOptions,
): Promise<AuthorizationOutcome> {
  let status: number | undefined;
  try {
    let result: ChannelAuthorizationResult;
    if (options.authorizer) {
      result = await options.authorizer(params);
    } else {
      const endpoint = options.authEndpoint ?? DEFAULT_AUTH_ENDPOINT;
      const headers = new Headers({ Accept: "application/json" });
      for (const [name, value] of Object.entries(options.authHeaders ?? {})) {
        setHeader(headers, name, value);
      }
      if (!headers.has("X-CSRF-TOKEN") && !headers.has("X-XSRF-TOKEN")) {
        const csrf = options.csrfHeader?.(endpoint);
        if (csrf) setHeader(headers, ...csrf);
      }
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: new URLSearchParams({
          socket_id: params.socketId,
          channel_name: params.channelName,
        }),
        credentials: "same-origin",
        // A redirect would carry the headers to an origin that was not checked.
        redirect: "error",
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
      status = response.status;
      if (!response.ok) {
        return failed(`Channel authorization was rejected (HTTP ${status}).`, status);
      }
      const body = await response.text();
      try {
        result = JSON.parse(body);
      } catch {
        // V8 quotes the input in the message (SPEC 7.4).
        return failed("Channel authorization response is not JSON.", status);
      }
    }
    if (typeof result?.auth !== "string") {
      return failed("Channel authorization response has no `auth` string.", status);
    }
    return { ok: true, result };
  } catch (cause) {
    return failed(`Channel authorization failed: ${messageOf(cause)}`, status);
  }
}

/** Node's fetch quotes a rejected value in the message, and it may be a credential (SPEC 3.3). */
function setHeader(headers: Headers, name: string, value: string): void {
  try {
    headers.set(name, value);
  } catch {
    throw new Error("An authorization header is not valid.");
  }
}

function failed(message: string, status?: number): AuthorizationOutcome {
  return { ok: false, error: channelError("PUSHER_CHANNEL_AUTH_FAILED", message, { status }) };
}
