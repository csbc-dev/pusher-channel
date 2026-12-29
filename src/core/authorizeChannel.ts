import { channelError, messageOf } from "./errors.js";
import type {
  ChannelAuthorizationParams,
  ChannelAuthorizationResult,
  PusherChannelError,
  PusherConnectionOptions,
} from "../types.js";

export const DEFAULT_AUTH_ENDPOINT = "/broadcasting/auth";
/** How long an authorization may take, by the request or by an `authorizer` (SPEC 6.9). */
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
      result = await inTime(options.authorizer(params));
    } else {
      // Empty counts as omitted, as in connectionKey() (SPEC 4.9).
      const endpoint = options.authEndpoint || DEFAULT_AUTH_ENDPOINT;
      checkEndpoint(endpoint);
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
    // Only a presence channel parses it, and needs it. On other channels it
    // may hold any data the endpoint signed (SPEC 6.5).
    if (params.channelName.startsWith("presence-") && !isObjectJson(result.channel_data)) {
      return failed(
        result.channel_data == null
          ? "Channel authorization response has no `channel_data`."
          : "Channel authorization response has an invalid `channel_data`.",
        status,
      );
    }
    return { ok: true, result };
  } catch (cause) {
    return failed(`Channel authorization failed: ${messageOf(cause)}`, status);
  }
}

/**
 * Bounds an `authorizer` as `AbortSignal.timeout()` bounds the request. Without
 * an answer pusher-js keeps the channel pending for the life of the socket, and
 * for a pending channel it asks nobody again: an equal subscribe() is not a
 * retry, and unsubscribe() then subscribe() only cancels and reinstates it. An
 * answer that comes after the limit settles nothing any more (SPEC 6.9).
 */
function inTime<T>(answer: T | Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("The authorizer did not answer in time.")),
      AUTH_TIMEOUT_MS,
    );
    Promise.resolve(answer).then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * fetch rejects an endpoint with credentials, and both fetch and URL quote an
 * endpoint they reject (SPEC 3.3). fetch resolves the endpoint against the
 * page. Without `//`, `http:` starts a path on an HTTP page but a host on any
 * other, and `https:` the reverse, so the endpoint is checked against a page
 * of each kind (SPEC 7.8).
 */
function checkEndpoint(endpoint: string): void {
  for (const page of ["http://localhost/", "https://localhost/"]) {
    let url: URL;
    try {
      url = new URL(endpoint, page);
    } catch {
      throw new Error("The authorization endpoint is not a valid URL.");
    }
    if (url.username || url.password) {
      throw new Error("The authorization endpoint must not contain credentials.");
    }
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

/**
 * On a presence channel pusher-js parses `channel_data` where an error is
 * lost, so a value that is not JSON, or is `null`, leaves the channel pending.
 * The protocol asks for an object, so anything else is refused. The value is
 * not quoted, as V8 would (SPEC 7.4).
 */
function isObjectJson(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function failed(message: string, status?: number): AuthorizationOutcome {
  return { ok: false, error: channelError("PUSHER_CHANNEL_AUTH_FAILED", message, { status }) };
}
