export type ReplayBoundedResult<T> =
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "cancelled" | "failed" | "timeout" };

export function replayIntegerLimit(
  value: number | undefined,
  fallback: number,
  maximum: number,
  label: string
): number {
  const candidate = value ?? fallback;
  if (
    !Number.isSafeInteger(candidate) ||
    candidate <= 0 ||
    candidate > maximum
  ) {
    throw new RangeError(`${label} is invalid.`);
  }
  return candidate;
}

export async function runReplayBounded<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal
): Promise<ReplayBoundedResult<T>> {
  if (parentSignal?.aborted === true) {
    return { status: "cancelled" };
  }
  const controller = new AbortController();
  let timedOut = false;
  let cancelled = false;
  const onAbort = (): void => {
    cancelled = true;
    controller.abort();
  };
  parentSignal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const task = Promise.resolve().then(() => operation(controller.signal));
    const value = await Promise.race([
      task.then(
        (result) => ({ ok: true as const, result }),
        () => ({ ok: false as const })
      ),
      new Promise<{ readonly ok: false }>((resolve) => {
        controller.signal.addEventListener(
          "abort",
          () => resolve({ ok: false }),
          { once: true }
        );
      })
    ]);
    if (!value.ok) {
      return {
        status: timedOut ? "timeout" : cancelled ? "cancelled" : "failed"
      };
    }
    return { status: "ok", value: value.result };
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onAbort);
  }
}
