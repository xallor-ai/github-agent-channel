import { setTimeout as delay } from "node:timers/promises";

function record(x: unknown): Record<string, unknown> {
  return typeof x === "object" && x !== null
    ? (x as Record<string, unknown>)
    : {};
}

// Inspect structured HTTP responses only. An ambiguous token mint, model call,
// transport exception without a response, or external write is never retried.
export function transientGet(error: unknown) {
  const e = record(error),
    response = record(e.response),
    headers = record(response.headers);
  const status = response.status;
  if (
    record(e.request).method !== "GET" ||
    status !== e.status ||
    typeof status !== "number" ||
    ![408, 429, 500, 502, 503, 504].includes(status)
  )
    return null;
  const retryAfter = headers["retry-after"];
  const waitMs =
    retryAfter === undefined
      ? status === 429
        ? Infinity
        : 500
      : typeof retryAfter === "string" && /^\d{1,8}$/.test(retryAfter)
        ? Number(retryAfter) * 1000
        : Infinity;
  const rid = headers["x-github-request-id"];
  return {
    status,
    waitMs,
    retryAfterMs:
      retryAfter !== undefined && Number.isFinite(waitMs) ? waitMs : undefined,
    requestId:
      typeof rid === "string" && /^[a-zA-Z0-9:-]{1,100}$/.test(rid)
        ? rid
        : undefined,
  };
}

export async function recoverDiffRead<T>(
  id: string,
  check: () => void,
  read: (
    stage: (name: "authorize" | "target" | "compare" | "recheck") => void,
  ) => Promise<T>,
  clock = { now: () => performance.now(), sleep: (ms: number) => delay(ms) },
) {
  const start = clock.now();
  for (let attempt = 1; ; attempt++) {
    check();
    let stage = "authorize";
    try {
      return await read((name) => {
        stage = name;
        check();
      });
    } catch (e) {
      const transient = transientGet(e);
      if (!transient) throw e;
      const elapsedMs = Math.floor(clock.now() - start);
      const sleepMs = Math.max(200, transient.waitMs);
      const retry =
        attempt === 1 &&
        transient.waitMs <= 2000 &&
        clock.now() - start + sleepMs < 30000;
      console.warn(
        JSON.stringify({
          event: "review_upstream_read",
          taskId: id,
          stage,
          attempt,
          elapsedMs,
          status: transient.status,
          requestId: transient.requestId,
          retryAfterMs: transient.retryAfterMs,
          retry,
        }),
      );
      if (!retry) throw e;
      await clock.sleep(sleepMs);
      if (clock.now() - start >= 30000) throw e;
    }
  }
}
