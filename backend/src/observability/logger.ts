/**
 * Structured logging. Spec: B-8.17, B-8.5, D-7.9, D-7.10, D-7.11.
 *
 * One JSON object per line, on stdout, with no dependency and no transport:
 * the process writes, the platform collects (D-4.x). A single sink is a
 * deliberate choice -- D-7.10 is verified by grepping *every* sink for a BVN,
 * and two sinks is two greps and one of them forgotten.
 *
 * Every line carries an `event`: a stable, dotted name chosen once and not
 * reworded, because D-7.10's alerting matches on it. The message a human reads
 * is assembled from the fields; there is no free-text message to parse.
 *
 * B-8.17 is the reason `child` exists. A money journey crosses the async
 * boundary -- a transfer is accepted by a request and dispatched by a worker
 * minutes later -- so the request id travels in the context of a child logger
 * and is stamped on every line either side of it. What the worker cannot
 * inherit (it runs in its own tick, long after the request returned) it looks
 * up: an order carries the id of the request that created it, so a worker line
 * names both its own job and that request.
 *
 * Everything passed in goes through `redact` first (B-8.5). A call site cannot
 * opt out, and bodies are never passed at all (D-7.11).
 */
import { redact } from "./redact.ts";

type Level = "debug" | "info" | "warn" | "error";

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Fields = Record<string, unknown>;

export interface Logger {
  debug(event: string, fields?: Fields): void;
  info(event: string, fields?: Fields): void;
  warn(event: string, fields?: Fields): void;
  error(event: string, fields?: Fields): void;
  /** A logger that stamps `fields` on every line, for B-8.17's request id. */
  child(fields: Fields): Logger;
}

/** Where a line goes. Replaceable so a test can read what was written. */
export type Sink = (line: string) => void;

const stdout: Sink = (line) => { process.stdout.write(`${line}\n`); };

function threshold(): number {
  const configured = (process.env.LOG_LEVEL ?? "").toLowerCase();
  if (configured in ORDER) return ORDER[configured as Level];
  // Tests are silent unless they install their own sink: 225 passing tests
  // that each print JSON hide the one line that matters.
  return process.env.NODE_ENV === "test" ? Number.MAX_SAFE_INTEGER : ORDER.info;
}

export function createLogger(sink: Sink = stdout, base: Fields = {}): Logger {
  const write = (level: Level, event: string, fields: Fields = {}): void => {
    // Read per line rather than once at construction: the process logger is
    // built on import, before a test has had a chance to set LOG_LEVEL.
    if (ORDER[level] < threshold()) return;

    const line = {
      time: new Date().toISOString(),
      level,
      event,
      ...redact({ ...base, ...fields }),
    };

    try {
      sink(JSON.stringify(line));
    } catch {
      // Serialisation failed on something exotic. Losing the detail is
      // acceptable; throwing out of a log call -- which sits inside a catch
      // block somewhere -- is not.
      sink(JSON.stringify({ time: line.time, level, event, log_error: "unserialisable" }));
    }
  };

  return {
    debug: (event, fields) => { write("debug", event, fields); },
    info: (event, fields) => { write("info", event, fields); },
    warn: (event, fields) => { write("warn", event, fields); },
    error: (event, fields) => { write("error", event, fields); },
    child: (fields) => createLogger(sink, { ...base, ...redact(fields) }),
  };
}

/**
 * The process logger. One instance, so `main.ts`, the router and the workers
 * write to the same stream; tests build their own with a sink they can read.
 */
export const logger: Logger = createLogger();
