/**
 * Throwaway probe for #136: the types `run.ts` (Node) and `page.ts` (the probe page) share, and the
 * commands the page sends the probe object (`worker.ts`).
 */

/** A tone crossing a level on one tap, stamped on the runner's wall clock (ms). */
export type ToneEvent = Readonly<{
  tap: "player" | "raw";
  freq: number;
  /** 0: -20 dB of the tone's amplitude; 1: -30 dB. */
  level: number;
  on: boolean;
  at: number;
}>;

/** A message from the object (its `output.*` controls and its `probe.*` marks), as received. */
export type Mark = Readonly<{
  type: string;
  recvAt: number;
  outputId?: string;
  /** The object's `Date.now()` when it happened. */
  at?: number;
  state?: string;
  playedMs?: number;
}>;

export type LocalEvent = Readonly<{
  kind: "muted" | "unmuted" | "track";
  at: number;
  outputId?: string;
}>;

export type Dump = Readonly<{
  toneEvents: readonly ToneEvent[];
  marks: readonly Mark[];
  localEvents: readonly LocalEvent[];
}>;

/** The remote audio track's `inbound-rtp` counters. */
export type InboundStats = Readonly<{
  packetsReceived: number;
  jitterBufferDelay: number;
  jitterBufferEmittedCount: number;
  jitterBufferTargetDelay: number;
  concealedSamples: number;
  silentConcealedSamples: number;
  totalSamplesReceived: number;
}>;

export type IceSummary = Readonly<{
  localCandidateType: string | null;
  localProtocol: string | null;
  remoteCandidateType: string | null;
  currentRoundTripTimeMs: number | null;
}>;

export type SeriesConfig = Readonly<{
  name: string;
  transport: "ws" | "sfu";
  trials: number;
  /** pause: each output is cancelled, then the page waits; chain: the next starts on the cancel. */
  mode: "pause" | "chain";
  gapMs: number;
  /** Strategy C: mute the player on `output.cancelled`, unmute on the next `output.started`. */
  mute: boolean;
}>;

export type Trial = {
  outputId: string;
  freq: number;
  sentStartAt: number;
  onsetAt: number | null;
  sentCancelAt: number | null;
  statsAfter300: InboundStats | null;
  statsAfter1200: InboundStats | null;
};

export type ClockSample = Readonly<{ rttMs: number; offsetMs: number }>;

export type StopSample = Readonly<{ outputId: string; freq: number; mutedAt: number }>;

export type NextOutput = Readonly<{
  outputId: string;
  freq: number;
  durationMs: number;
  gapMs: number;
}>;

/** What the page tells the object over `/control`. */
export type Command =
  | Readonly<{ cmd: "configure"; transport: "sfu"; feed: "stop" | "silence" | "clocked" }>
  | Readonly<{ cmd: "start"; outputId: string; freq: number; durationMs: number }>
  | Readonly<{ cmd: "cancel"; outputId: string; next: NextOutput | null }>;

export type SessionDescription = Readonly<{ type: "offer" | "answer"; sdp: string }>;

export type ProbeApi = Readonly<{
  init: (controlUrl: string) => Promise<void>;
  clockSync: (clockUrl: string) => Promise<ClockSample[]>;
  startWsMedia: (mediaUrl: string) => Promise<void>;
  stopWsMedia: () => void;
  prepareSfu: () => void;
  acceptOffer: (offer: SessionDescription) => Promise<SessionDescription>;
  waitConnected: (timeoutMs: number) => Promise<string>;
  inboundStats: () => Promise<InboundStats | null>;
  iceSummary: () => Promise<IceSummary | null>;
  runSeries: (config: SeriesConfig) => Promise<Trial[]>;
  stopCheck: (trials: number) => Promise<StopSample[]>;
  send: (command: Command) => void;
  closeAll: () => void;
  dump: () => Dump;
}>;

declare global {
  interface Window {
    probe?: ProbeApi;
  }
}
