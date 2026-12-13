import { LogController } from "fastify";
import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * Request-log quieting (v42).
 *
 * The engine polls GET /internal/control once a second. With the
 * default Fastify request logging that is two log lines a second,
 * forever — so `docker compose logs api` is a wall of healthy 200s
 * and a real error scrolls out of the tail window in minutes (it
 * hid the 2026-12-12 symbol-search failure during diagnosis).
 *
 * This controller silences only the successful poll traffic:
 *   - no "incoming request" line for the poll route, and
 *   - no "request completed" line when the poll answers 2xx.
 * A poll that errors (non-2xx or a thrown error) still logs its
 * completion/error line, and every other route logs exactly as
 * before.
 */

/** Engine poll routes whose successful traffic is log noise. */
const POLL_PATHS = new Set(["/internal/control"]);

function isPollRequest(request: FastifyRequest): boolean {
  return POLL_PATHS.has(request.url.split("?")[0] ?? "");
}

export class PollQuietLogController extends LogController {
  override incomingRequest(
    request: FastifyRequest,
    reply: FastifyReply,
    metadata?: Record<string, unknown>,
  ): void {
    if (isPollRequest(request)) return;
    super.incomingRequest(request, reply, metadata);
  }

  override requestCompleted(
    error: Error | null | undefined,
    request: FastifyRequest,
    reply: FastifyReply,
    metadata?: Record<string, unknown>,
  ): void {
    if (!error && reply.statusCode < 300 && isPollRequest(request)) return;
    super.requestCompleted(error, request, reply, metadata);
  }
}
