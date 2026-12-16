import type { BrowserClock } from "../browserClock";

type Pending = Readonly<{ at: number; order: number; tick: () => void }>;

/**
 * A clock the test moves: the session's or the application's timers fall due only when the test
 * advances it, in the order they fall due, and a cancelled one never runs.
 */
export class ManualClock {
  private time: number;
  private order = 0;
  private readonly ticks = new Set<Pending>();

  constructor(startsAt = 0) {
    this.time = startsAt;
  }

  readonly clock: BrowserClock = {
    now: () => this.time,
    after: (delayMs, tick) => {
      const pending = { at: this.time + Math.max(0, delayMs), order: this.order, tick };
      this.order += 1;
      this.ticks.add(pending);

      return () => {
        this.ticks.delete(pending);
      };
    },
  };

  /** The timers set and neither run nor cancelled yet. */
  get pending(): number {
    return this.ticks.size;
  }

  /** The next timer to fall due, at or before `until`. */
  private next(until: number): Pending | undefined {
    let next: Pending | undefined;

    for (const pending of this.ticks)
      if (
        pending.at <= until &&
        (next === undefined ||
          pending.at < next.at ||
          (pending.at === next.at && pending.order < next.order))
      )
        next = pending;

    return next;
  }

  /** Moves the time on by `ms`, running each timer that falls due on the way, in order. */
  advance(ms: number): void {
    const until = this.time + ms;

    for (let due = this.next(until); due !== undefined; due = this.next(until)) {
      this.ticks.delete(due);
      this.time = due.at;
      due.tick();
    }

    this.time = until;
  }

  /**
   * As `advance`, for code that awaits between its timers: what each timer started settles before
   * the next falls due, and before the test goes on.
   */
  async advanceAsync(ms: number): Promise<void> {
    const until = this.time + ms;
    await afterPromises();

    for (let due = this.next(until); due !== undefined; due = this.next(until)) {
      this.ticks.delete(due);
      this.time = due.at;
      due.tick();
      await afterPromises();
    }

    this.time = until;
  }
}

/**
 * Lets every promise the code under test already settled run on, before the test goes on: a
 * message on a channel of its own arrives only once no promise reaction is left to run.
 */
export function afterPromises(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}
