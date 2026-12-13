import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";

export const APP_KEY = "test-key";
const APP_SECRET = "test-secret";

interface Member {
  user_id: string | number;
  user_info: unknown;
}

interface Connection {
  socketId: string;
  socket: WebSocket;
  channels: Map<string, Member | null>;
}

/**
 * In-process server for the Pusher protocol v7 plus a Laravel-like
 * `/broadcasting/auth`. Signatures are verified for real, so a client that
 * sends the wrong socket id or channel is rejected as it would be in
 * production. It follows the published protocol; it is not Reverb.
 */
export class FakePusherServer {
  readonly connections = new Set<Connection>();
  readonly authRequests: { headers: IncomingMessage["headers"]; body: URLSearchParams }[] = [];
  /** Every frame received, in order, as `event channel`. */
  readonly frames: string[] = [];
  /** Everything received, unparsed, to assert what is never sent. */
  readonly raw: string[] = [];
  totalConnections = 0;
  /** Override the authorization response; `null` signs normally. */
  onAuth: ((channel: string) => Promise<{ status: number; body: string; location?: string } | null>) | null = null;
  /** When set, subscriptions are rejected with this, as Reverb 1.14 does over its channel quota. */
  subscriptionError: { type: string; error: string; status: number } | null = null;
  /**
   * When set, a subscription gets only this `pusher:error`, which names no
   * channel and is no refusal of a signature. Reverb sends 4200 or 4301 for
   * some subscriptions (SPEC 6.6), and the subscription then has no answer.
   */
  namelessError: { code: number; message: string } | null = null;
  /** The user that `/broadcasting/auth` signs into presence channels. */
  presenceMember: Member = { user_id: "u1", user_info: { name: "Me" } };
  /**
   * When set, presence successes wait for `releasePresence()`, as Reverb's can
   * with horizontal scaling. The subscription counts at once, as it does there.
   */
  holdPresence = false;

  private _http!: Server;
  private _wss!: WebSocketServer;
  private _nextSocket = 1;
  private readonly _held: (() => void)[] = [];

  get port(): number { return (this._http.address() as AddressInfo).port; }
  get authEndpoint(): string { return `http://127.0.0.1:${this.port}/broadcasting/auth`; }

  async start(): Promise<void> {
    this._http = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", async () => {
        this.raw.push(req.url!, ...req.rawHeaders, raw);
        const body = new URLSearchParams(raw);
        this.authRequests.push({ headers: req.headers, body });
        const channel = body.get("channel_name")!;
        const override = await this.onAuth?.(channel);
        if (override) {
          if (override.location) res.setHeader("location", override.location);
          res.writeHead(override.status).end(override.body);
          return;
        }
        const socketId = body.get("socket_id")!;
        const channelData = channel.startsWith("presence-")
          ? JSON.stringify(this.presenceMember)
          : undefined;
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          auth: `${APP_KEY}:${this._sign(socketId, channel, channelData)}`,
          ...(channelData ? { channel_data: channelData } : {}),
        }));
      });
    });
    this._wss = new WebSocketServer({ server: this._http });
    this._wss.on("connection", (socket, req) => this._accept(socket, req));
    await new Promise<void>((resolve) => this._http.listen(0, "127.0.0.1", resolve));
  }

  async stop(): Promise<void> {
    this.dropAll();
    this._wss.close();
    this._http.closeAllConnections();
    await new Promise((resolve) => this._http.close(resolve));
  }

  /** Kill sockets without a close frame, like a network failure. */
  dropAll(): void {
    for (const { socket } of this.connections) socket.terminate();
  }

  broadcast(channel: string, event: string, data: unknown): void {
    for (const connection of this.connections) {
      if (connection.channels.has(channel)) this._send(connection, event, data, channel);
    }
  }

  subscribers(channel: string): number {
    return [...this.connections].filter((connection) => connection.channels.has(channel)).length;
  }

  /** Send the presence successes held so far, in order. */
  releasePresence(): void {
    for (const send of this._held.splice(0)) send();
  }

  private _sign(socketId: string, channel: string, channelData?: string): string {
    const payload = [socketId, channel, ...(channelData ? [channelData] : [])].join(":");
    return createHmac("sha256", APP_SECRET).update(payload).digest("hex");
  }

  private _send(to: Connection, event: string, data: unknown, channel?: string): void {
    // The protocol double-encodes `data`.
    to.socket.send(JSON.stringify({ event, data: JSON.stringify(data), ...(channel ? { channel } : {}) }));
  }

  private _accept(socket: WebSocket, req: IncomingMessage): void {
    this.totalConnections++;
    this.raw.push(req.url!, ...req.rawHeaders);
    const connection: Connection = {
      socketId: `1.${this._nextSocket++}`,
      socket,
      channels: new Map(),
    };
    if (!req.url!.startsWith(`/app/${APP_KEY}?`)) {
      this._send(connection, "pusher:error", { code: 4001, message: "Application does not exist" });
      return;
    }
    this.connections.add(connection);
    socket.on("close", () => this.connections.delete(connection));
    socket.on("message", (raw) => {
      this.raw.push(String(raw));
      this._receive(connection, JSON.parse(String(raw)));
    });
    this._send(connection, "pusher:connection_established", {
      socket_id: connection.socketId,
      activity_timeout: 30,
    });
  }

  private _receive(from: Connection, frame: any): void {
    const { event, data } = frame;
    this.frames.push(`${event} ${data?.channel ?? frame.channel ?? ""}`.trim());
    if (event === "pusher:ping") {
      this._send(from, "pusher:pong", {});
    } else if (event === "pusher:unsubscribe") {
      from.channels.delete(data.channel);
    } else if (event === "pusher:subscribe") {
      const { channel, auth, channel_data } = data;
      const guarded = /^(private|presence)-/.test(channel);
      if (guarded && auth !== `${APP_KEY}:${this._sign(from.socketId, channel, channel_data)}`) {
        this._send(from, "pusher:error", { code: 4009, message: "Connection is unauthorized" });
        return;
      }
      if (this.namelessError) {
        this._send(from, "pusher:error", this.namelessError);
        return;
      }
      if (this.subscriptionError) {
        this._send(from, "pusher:subscription_error", this.subscriptionError, channel);
        return;
      }
      const member = channel_data ? JSON.parse(channel_data) : null;
      from.channels.set(channel, member);
      const payload = member
        ? { presence: { ids: [member.user_id], hash: { [member.user_id]: member.user_info }, count: 1 } }
        : {};
      const succeed = () => this._send(from, "pusher_internal:subscription_succeeded", payload, channel);
      if (this.holdPresence && channel.startsWith("presence-")) this._held.push(succeed);
      else succeed();
    } else if (event.startsWith("client-")) {
      for (const other of this.connections) {
        if (other !== from && other.channels.has(frame.channel)) {
          this._send(other, event, data, frame.channel);
        }
      }
    }
  }
}
