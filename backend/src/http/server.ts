/**
 * The HTTP server, and the worker loops that run beside it.
 * Spec: B-1.1 (see router.ts for the deviation), B-6.41 to B-6.58, D-3.1.
 *
 * `createApiServer` takes its providers rather than importing them, so a test
 * drives the same routes the deployment does with fakes underneath. Nothing in
 * here constructs a provider; `main.ts` does that.
 */
import { createServer, type Server } from "node:http";
import { runProvisioningWorker } from "../accounts/provisioning.ts";
import { runBillsRequeryWorker } from "../workers/billsRequeryWorker.ts";
import { runFundingWorker, runInflowRequerySweep } from "../workers/fundingWorker.ts";
import { runCoolingOffDispatcher, runTransfersRequeryWorker } from "../workers/transfersWorker.ts";
import { ensureYesterdayReconciled } from "../reconciliation/daily.ts";
import { logger, type Logger } from "../observability/logger.ts";
import { buildRouter, type Dependencies } from "./routes.ts";

/**
 * One line per job run, and one per item it touched. Spec: B-8.17, D-7.9.
 *
 * Every worker returns a report array and logs nothing itself, so the logging
 * decision is made once, here, rather than in five jobs that would drift
 * apart. An item's report carries `originRequestId` -- the HTTP request that
 * started the journey (migration 015) -- which is what makes a grep for one
 * request id return both the acceptance and this, minutes later.
 *
 * A tick that did nothing logs at debug: at five seconds, info would be
 * seventeen thousand lines a day saying the queue was empty.
 */
function logWork(job: string, result: unknown, durationMs: number): void {
  const items = Array.isArray(result) ? result : [];

  logger[items.length > 0 ? "info" : "debug"]("worker.run", {
    job, processed: items.length, duration_ms: durationMs,
  });

  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    logger.info("worker.item", { job, ...snakeKeys(item as Record<string, unknown>) });
  }
}

/**
 * Report objects are camelCase because they are TypeScript; log fields are
 * snake_case because they are queried by whoever is on call at 3am. Converted
 * here rather than renaming every report field, so the reports stay idiomatic
 * for their callers and the logs stay consistent for their readers.
 */
function snakeKeys(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)] = value;
  }
  return out;
}

export function createApiServer(deps: Dependencies, log: Logger = logger): Server {
  const router = buildRouter(deps);
  // Injectable for the same reason the providers are: a test asserts on what
  // was logged (D-7.10, D-7.11) rather than on stdout.
  router.log = log;
  return createServer((request, response) => {
    // dispatch renders every error itself; this catch exists only so a bug in
    // the renderer cannot take the process down with an unhandled rejection.
    void router.dispatch(request, response).catch((error: unknown) => {
      router.onError("dispatch", error);
      if (!response.headersSent) response.writeHead(500).end("{}");
    });
  });
}

/**
 * The background jobs. Spec: B-6.9, B-6.15, B-6.22, B-6.28, D-3.1.
 *
 * One process runs these on a timer, which is the B-1.2 deviation already
 * recorded: no Redis, no BullMQ, the queues are tables and
 * `FOR UPDATE SKIP LOCKED` is what makes two of these processes safe.
 */
export interface WorkerLoops {
  stop(): Promise<void>;
}

const SECOND = 1000;

export function startWorkers(deps: Dependencies, onError: (e: unknown) => void): WorkerLoops {
  let stopping = false;
  const running = new Set<Promise<void>>();

  const every = (seconds: number, name: string, job: () => Promise<unknown>): void => {
    const timer = setInterval(() => {
      if (stopping) return;
      const started = Date.now();
      // Tracked so stop() can wait: killing a process mid-job is safe (every
      // job is transactional) but waiting makes shutdown logs readable.
      const attempt = job().then((result) => {
        logWork(name, result, Date.now() - started);
      }, (error: unknown) => {
        onError(new Error(`worker ${name} failed`, { cause: error }));
      });
      running.add(attempt);
      void attempt.finally(() => running.delete(attempt));
    }, seconds * SECOND);
    timer.unref();
    timers.push(timer);
  };

  const timers: NodeJS.Timeout[] = [];

  every(5, "funding", () => runFundingWorker(deps.accounts));
  every(30, "provisioning", () => runProvisioningWorker(deps.accounts));
  every(30, "bills-requery", () => runBillsRequeryWorker(deps.bills));
  every(15, "cooling-off", () => runCoolingOffDispatcher(deps.transfers));
  every(30, "transfers-requery", () => runTransfersRequeryWorker(deps.transfers));
  // handoff 6.2.5: the webhook that never arrives. A 2-hour window, so a
  // partner outage shorter than that resolves itself without anyone looking.
  every(600, "inflow-sweep", () =>
    runInflowRequerySweep(deps.accounts, new Date(Date.now() - 2 * 3600 * SECOND)));
  // B-8.11 / D-11.1: yesterday, hourly until it has been done. Hourly rather
  // than at a fixed hour because a process that restarts at midnight would
  // otherwise skip a day, and gate two counts days.
  every(3600, "reconciliation", () =>
    ensureYesterdayReconciled(deps.accounts, deps.bills));

  return {
    async stop() {
      stopping = true;
      for (const timer of timers) clearInterval(timer);
      await Promise.all([...running]);
    },
  };
}
