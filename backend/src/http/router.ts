/**
 * A router over `node:http`. Spec: B-1.1 (see the deviation below), B-4.16,
 * B-6.41 to B-6.58.
 *
 * **Deviation from B-1.1, decided rather than drifted into.** That item picks
 * NestJS. NestJS declares modules and controllers with decorators, which need
 * `emitDecoratorMetadata`, which Node's type-stripping mode does not support --
 * so adopting it means adding a transpiler and a build step. The controllers
 * here are thin by design: every money rule lives below them, in code that
 * knows nothing about HTTP. Moving to NestJS later means rewriting this file
 * and nothing else.
 *
 * What this does provide, because a money API needs them and they are easy to
 * forget per-route: the single error envelope (B-6.59), the `Idempotency-Key`
 * requirement on every write (B-4.16), a request id threaded into logs
 * (B-8.17), and a body-size cap.
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PoolClient } from "pg";
import { authenticate, type Authenticated } from "../auth/tokens.ts";
import { withTransaction } from "../db/pool.ts";
import { logger, type Logger } from "../observability/logger.ts";
import { BadRequest, renderError } from "./envelope.ts";

const MAX_BODY_BYTES = 64 * 1024;

export interface RequestContext {
  readonly requestId: string;
  readonly method: string;
  readonly path: string;
  readonly params: Record<string, string>;
  readonly query: URLSearchParams;
  readonly body: Record<string, unknown>;
  /**
   * The body exactly as it arrived. A webhook signature covers these bytes, and
   * `JSON.stringify(parsed)` is a different string -- so a re-serialised body
   * would fail every signature check that is actually valid (B-5.1).
   */
  readonly rawBody: string;
  readonly headers: IncomingMessage["headers"];
  readonly ip: string | undefined;
  /** Present only on routes declared `auth: true`. */
  readonly session?: Authenticated | undefined;
  /** B-4.16. Guaranteed present on a write route. */
  readonly idempotencyKey?: string | undefined;
}

interface RouteResult {
  readonly status?: number | undefined;
  readonly body?: unknown;
}

export interface Route {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  /** `/transactions/:id` — one segment per `:name`. */
  readonly path: string;
  readonly auth: boolean;
  /**
   * Writes need an `Idempotency-Key` (B-4.16). Declared per route rather than
   * assumed from the method, because `/auth/otp/send` is a POST that cannot
   * sensibly carry one and `POST /transfers` must not be allowed without one.
   */
  readonly idempotent?: boolean | undefined;
  handle(context: RequestContext, client: PoolClient): Promise<RouteResult>;
}

interface Compiled extends Route {
  readonly segments: string[];
}

export class Router {
  private readonly routes: Compiled[] = [];
  /**
   * The log. Replaceable, so a test can read what was written -- and so the
   * process logger is the only thing that touches stdout (B-8.17).
   */
  log: Logger = logger;
  /**
   * Where unexpected errors go. Replaceable, so tests stay quiet. The default
   * is the structured log, at error level, with the request id on the line.
   */
  onError: (requestId: string, error: unknown) => void = (requestId, error) => {
    this.log.error("http.unhandled", { request_id: requestId, error });
  };

  add(...routes: Route[]): this {
    for (const route of routes) {
      this.routes.push({ ...route, segments: route.path.split("/").filter(Boolean) });
    }
    return this;
  }

  async dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const requestId = randomUUID();
    const started = Date.now();
    response.setHeader("x-request-id", requestId);
    let userId: string | undefined;

    /**
     * The access log. One line per request, after the reply is written.
     *
     * D-7.11: no body, and no query string -- not even on a GET. A body on
     * these endpoints is a PIN or a BVN, and a query string is where an
     * identity field ends up when someone takes a shortcut (ADMIN A-1.8 bans
     * PII in URLs for the same reason). The path is logged with its parameters
     * still in it, which is how an account id gets in; that is a uuid of ours,
     * not the user's data.
     */
    const access = (status: number, errorCode?: string): void => {
      this.log.info("http.request", {
        request_id: requestId,
        method: request.method ?? "GET",
        path: new URL(request.url ?? "/", "http://localhost").pathname,
        status,
        duration_ms: Date.now() - started,
        ...(userId === undefined ? {} : { user_id: userId }),
        ...(errorCode === undefined ? {} : { error_code: errorCode }),
      });
    };

    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      const matched = this.match(request.method ?? "GET", url.pathname);

      if (!matched) {
        send(response, 404, {
          error: { code: "NOT_FOUND", message: "no such endpoint" },
        });
        access(404, "NOT_FOUND");
        return;
      }

      const { body, rawBody } = await readBody(request);
      const idempotencyKey = header(request, "idempotency-key");

      if (matched.route.idempotent && !idempotencyKey) {
        // B-4.16 is a blocker, so this is refused rather than defaulted. A
        // server-generated key would make every retry a second payment.
        throw new BadRequest("IDEMPOTENCY_KEY_REQUIRED",
          "this endpoint requires an Idempotency-Key header");
      }

      const result = await withTransaction(async (client) => {
        const session = matched.route.auth
          ? await authenticate(client, bearer(request))
          : undefined;
        userId = session?.userId;

        return matched.route.handle({
          requestId,
          method: request.method ?? "GET",
          path: url.pathname,
          params: matched.params,
          query: url.searchParams,
          body,
          rawBody,
          headers: request.headers,
          ip: clientIp(request),
          session,
          idempotencyKey,
        }, client);
      });

      send(response, result.status ?? 200, result.body ?? {});
      access(result.status ?? 200);
    } catch (error) {
      const rendered = renderError(error, requestId);
      if (rendered.internal !== undefined) this.onError(requestId, rendered.internal);
      send(response, rendered.status, rendered.body);
      access(rendered.status, errorCodeOf(rendered.body));
    }
  }

  private match(method: string, pathname: string): {
    route: Compiled; params: Record<string, string>;
  } | null {
    const parts = pathname.split("/").filter(Boolean);

    for (const route of this.routes) {
      if (route.method !== method || route.segments.length !== parts.length) continue;

      const params: Record<string, string> = {};
      let ok = true;
      for (const [index, segment] of route.segments.entries()) {
        const part = parts[index]!;
        if (segment.startsWith(":")) params[segment.slice(1)] = decodeURIComponent(part);
        else if (segment !== part) { ok = false; break; }
      }
      if (ok) return { route, params };
    }
    return null;
  }
}

/** The envelope's code, for the access line. Shape per B-6.59. */
function errorCodeOf(body: unknown): string | undefined {
  const code = (body as { error?: { code?: unknown } } | undefined)?.error?.code;
  return typeof code === "string" ? code : undefined;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    // None of this API's responses should ever be cached by anything.
    "cache-control": "no-store",
  });
  response.end(payload);
}

interface ReadBody {
  readonly body: Record<string, unknown>;
  readonly rawBody: string;
}

async function readBody(request: IncomingMessage): Promise<ReadBody> {
  if (request.method === "GET" || request.method === "DELETE") {
    return { body: {}, rawBody: "" };
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    // Capped, so an unbounded body cannot exhaust memory before parsing.
    if (size > MAX_BODY_BYTES) {
      throw new BadRequest("BODY_TOO_LARGE", "request body is too large");
    }
    chunks.push(chunk as Buffer);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return { body: {}, rawBody: raw };

  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return { body: parsed as Record<string, unknown>, rawBody: raw };
  } catch {
    throw new BadRequest("INVALID_JSON", "request body must be a JSON object");
  }
}

const header = (request: IncomingMessage, name: string): string | undefined => {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

function bearer(request: IncomingMessage): string {
  const authorization = header(request, "authorization") ?? "";
  const [scheme, token] = authorization.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    throw new BadRequest(
      "UNAUTHENTICATED", "a bearer access token is required", 401);
  }
  return token;
}

/**
 * The caller's address, for the OTP rate limit (B-6.1). `x-forwarded-for` is
 * trusted only when TRUST_PROXY is set: taken unconditionally it is
 * attacker-controlled, and the rate limit it feeds would be bypassable with a
 * header.
 */
function clientIp(request: IncomingMessage): string | undefined {
  if (process.env.TRUST_PROXY === "1") {
    const forwarded = header(request, "x-forwarded-for");
    const first = forwarded?.split(",")[0]?.trim();
    if (first) return first;
  }
  return request.socket.remoteAddress ?? undefined;
}
