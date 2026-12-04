/**
 * One turn of a delivered transcript: its role and text, and, from a Runtime that delivers them
 * (#1273), what links it to its records in the Run's diagnostic log: its interview step, and for
 * a participant turn its commit id and whether it was ignored, for an interviewer turn its output
 * id, OpenAI's reply id where there is one, whether it was cut, and its output tokens, null when
 * unknown. A turn delivered or stored before #1273 holds role and text only.
 */
export type RuntimeTranscriptTurn =
  | Readonly<{ role: "participant" | "conversationAgent"; text: string }>
  | RuntimeParticipantTurn
  | RuntimeInterviewerTurn;

export type RuntimeParticipantTurn = Readonly<{
  role: "participant";
  text: string;
  step: string;
  commitId: string;
  ignored: boolean;
}>;

export type RuntimeInterviewerTurn = Readonly<{
  role: "conversationAgent";
  text: string;
  step: string;
  outputId: string;
  replyId: string | null;
  cut: boolean;
  outputTokens: number | null;
}>;

export type RuntimeTranscript = Readonly<{
  turns: readonly RuntimeTranscriptTurn[];
}>;

export type RuntimeTranscriptSnapshot = Readonly<{
  revision: number;
  digest: string;
  turnCount: number;
  transcript: RuntimeTranscript;
}>;

export type RuntimeTranscriptSnapshotRef = Readonly<{
  revision: number;
  digest: string;
  turnCount: number;
}>;

/** Each role's fields, in the order the canonical form, and so the digest, writes them. */
const canonicalFields = {
  participant: ["role", "text", "step", "commitId", "ignored"],
  conversationAgent: ["role", "text", "step", "outputId", "replyId", "cut", "outputTokens"],
} as const;

/**
 * The transcript as the digest covers it: each turn's fields in its role's order, those it holds
 * only, so a turn of role and text alone, as before #1273, reads as it always did.
 */
export function canonicalizeRuntimeTranscript(transcript: RuntimeTranscript): string {
  return JSON.stringify({
    turns: transcript.turns.map((turn) => {
      const fields: Readonly<Record<string, unknown>> = turn;

      return Object.fromEntries(
        canonicalFields[turn.role].flatMap((field) =>
          Object.hasOwn(fields, field) ? [[field, fields[field]]] : [],
        ),
      );
    }),
  });
}

export async function computeRuntimeTranscriptDigest(
  transcript: RuntimeTranscript,
): Promise<string> {
  const encoded = new TextEncoder().encode(canonicalizeRuntimeTranscript(transcript));
  const digest = await crypto.subtle.digest("SHA-256", encoded);

  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );

  return `sha256:${hex}`;
}

export async function createRuntimeTranscriptSnapshot(
  revision: number,
  transcript: RuntimeTranscript,
): Promise<RuntimeTranscriptSnapshot> {
  return {
    revision,
    digest: await computeRuntimeTranscriptDigest(transcript),
    turnCount: transcript.turns.length,
    transcript,
  };
}

export function toTranscriptSnapshotRef(
  snapshot: RuntimeTranscriptSnapshot,
): RuntimeTranscriptSnapshotRef {
  return {
    revision: snapshot.revision,
    digest: snapshot.digest,
    turnCount: snapshot.turnCount,
  };
}

export function matchesTranscriptSnapshotRef(
  snapshot: RuntimeTranscriptSnapshot,
  reference: RuntimeTranscriptSnapshotRef,
): boolean {
  return (
    snapshot.revision === reference.revision &&
    snapshot.digest === reference.digest &&
    snapshot.turnCount === reference.turnCount
  );
}

export function matchesTranscriptSnapshotIdentity(
  left: RuntimeTranscriptSnapshotRef | null,
  right: RuntimeTranscriptSnapshotRef | null,
): boolean {
  return (
    left !== null &&
    right !== null &&
    left.revision === right.revision &&
    left.digest === right.digest &&
    left.turnCount === right.turnCount
  );
}
