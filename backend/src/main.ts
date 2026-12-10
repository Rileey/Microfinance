/**
 * The process entry point. Spec: D-1.3, D-2.1, B-8.17.
 *
 * Reads its configuration from the environment, refuses to start if anything
 * required is missing, and exits on a signal after finishing what it is doing.
 * A missing variable is a startup failure rather than a default, because every
 * default here would be a wrong one: a weak token secret or a sandbox provider
 * in production is worse than a process that will not boot.
 */
import { closePool } from "./db/pool.ts";
import { logger } from "./observability/logger.ts";
import { createApiServer, startWorkers } from "./http/server.ts";
import { sandboxProviders } from "./providers/sandbox.ts";
import type { Dependencies } from "./http/routes.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function buildDependencies(): Dependencies {
  const mode = process.env.PROVIDER_MODE ?? "";

  if (mode === "sandbox") {
    // Local and staging only. sandboxProviders itself refuses to exist when
    // NODE_ENV is production, so this branch cannot be reached there even if
    // someone sets the variable.
    return { ...sandboxProviders(required("WEBHOOK_SECRET")),
      privacyPolicyVersion: required("PRIVACY_POLICY_VERSION") };
  }

  // B-12.1 is still open: no partner has been chosen, so there is no live
  // provider to wire. This is a gap stated out loud rather than a stub that
  // would look like an integration.
  throw new Error(
    "no live provider adapters exist yet (B-12.1 is open). Set PROVIDER_MODE=sandbox "
    + "to run locally, or add the chosen partner's adapter under src/providers/.");
}

async function main(): Promise<void> {
  required("DATABASE_URL");
  required("AUTH_TOKEN_SECRET");

  const deps = buildDependencies();
  const port = Number(process.env.PORT ?? 3000);

  // Every worker failure lands here: one event name, so D-7.10's alerting has
  // a single thing to count (B-8.16).
  const log = (error: unknown): void => { logger.error("worker.failed", { error }); };
  const server = createApiServer(deps);
  const workers = startWorkers(deps, log);

  await new Promise<void>((resolve) => server.listen(port, resolve));
  logger.info("process.listening", { port, provider_mode: process.env.PROVIDER_MODE });

  const shutdown = (signal: string): void => {
    logger.info("process.draining", { signal });
    // In-flight requests finish; each is one transaction, so nothing is left
    // half-posted either way.
    server.close(() => {
      void workers.stop().then(closePool).then(() => {
        logger.info("process.stopped", { signal });
        process.exit(0);
      });
    });
  };
  process.on("SIGTERM", () => { shutdown("SIGTERM"); });
  process.on("SIGINT", () => { shutdown("SIGINT"); });
}

await main();
