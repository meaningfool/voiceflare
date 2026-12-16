/**
 * The page's clock, as a port: a browser media session and the application around it read the
 * time and set their timers through it, never through the page's globals, so that a test or an
 * application can give its own. It follows the media session's own clock in Runtime
 * (`worker/media/mediaSession.ts`), and `after` returns the function that cancels its tick.
 */
export type BrowserClock = Readonly<{
  /** The time, in milliseconds since the epoch. */
  now: () => number;
  /** Calls `tick` once, `delayMs` from now; the function it returns cancels the tick. */
  after: (delayMs: number, tick: () => void) => () => void;
}>;

/**
 * The page's own clock: `Date.now`, `setTimeout` and `clearTimeout`, read when they are called, so
 * that a page or a test that replaces them is followed.
 */
export const browserClock: BrowserClock = {
  now: () => Date.now(),
  after(delayMs, tick) {
    const timer = setTimeout(tick, delayMs);

    return () => clearTimeout(timer);
  },
};

/**
 * Runs `call` with a signal that aborts with `signal`, or `delayMs` from now on `clock`, as
 * `AbortSignal.timeout` does on the page's clock; the timer is cancelled once the call settles.
 */
export async function withClockTimeout<A>(
  clock: BrowserClock,
  delayMs: number,
  signal: AbortSignal,
  call: (signal: AbortSignal) => Promise<A>,
): Promise<A> {
  const timeout = new AbortController();
  const cancel = clock.after(delayMs, () =>
    timeout.abort(new DOMException("The operation timed out.", "TimeoutError")),
  );

  try {
    return await call(AbortSignal.any([signal, timeout.signal]));
  } finally {
    cancel();
  }
}
