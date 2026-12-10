/**
 * Loading, error and retry for one network call. Spec: M-3.10 (blocker).
 *
 * Every screen that calls the API must show a loading state, a plain-words
 * error, and a retry -- "no silent failures, no spinner that never resolves".
 * Rather than trust fourteen screens to remember that, there is one hook, and
 * the three states are the only shape it can be in.
 *
 * **Open decision (M-1.13).** The spec proposes TanStack Query for exactly
 * this, and it is the right answer once there is caching and invalidation to
 * do across screens. It is not here yet because the mobile lead has not
 * confirmed the dependency and this app has one endpoint. Everything that
 * touches the network goes through this hook, so swapping it is a change to
 * this file and to each `useRequest(` call site -- not a rewrite.
 */
import { useCallback, useEffect, useState } from "react";

export type RequestState<T> =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: unknown }
  | { readonly status: "success"; readonly data: T };

export interface Request<T> {
  readonly state: RequestState<T>;
  /** Re-run it. Used by the retry button and by pull-to-refresh. */
  readonly reload: () => void;
  /** True while a reload runs over an answer already on screen. */
  readonly refreshing: boolean;
}

/**
 * @param run  The call. Wrap it in `useCallback`, or it re-runs every render.
 *             It is handed an `AbortSignal` that fires when the screen goes or
 *             when a second attempt replaces this one.
 */
export function useRequest<T>(run: (signal: AbortSignal) => Promise<T>): Request<T> {
  const [state, setState] = useState<RequestState<T>>({ status: "loading" });
  const [refreshing, setRefreshing] = useState(false);
  /**
   * Bumping this is what re-runs the effect. The alternative -- calling the
   * request from inside the effect body and setting state there -- makes the
   * effect both the subscription and the state update, which React warns
   * about and which is how a retry turns into a render loop.
   */
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    // Set by cleanup, so a reply that arrives after the screen is gone, or
    // after a second attempt started, cannot write over newer state.
    let live = true;

    run(controller.signal)
      .then((data) => { if (live) setState({ status: "success", data }); })
      .catch((error: unknown) => { if (live) setState({ status: "error", error }); })
      .finally(() => { if (live) setRefreshing(false); });

    return () => {
      live = false;
      controller.abort();
    };
  }, [run, attempt]);

  const reload = useCallback(() => {
    // A retry over an error clears the screen and shows the spinner; a
    // pull-to-refresh over an answer leaves the answer up, because taking a
    // balance off the screen to fetch the same balance reads as a fault.
    if (state.status === "success") setRefreshing(true);
    else setState({ status: "loading" });
    setAttempt((n) => n + 1);
  }, [state.status]);

  return { state, reload, refreshing };
}
