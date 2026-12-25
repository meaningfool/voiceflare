/**
 * The codec of one stored table, whose version moves on its own, one release at a time. Each row is
 * JSON naming its table's kind and the version it was written at, with its content beside them.
 *
 * A deploy that moves a table to version N writes N, and still reads the rows the release before it
 * wrote, at N - 1, so a Run in progress over the deploy ends as any restart ends one (invariant 4),
 * with everything it had stored. Both versions are decoded strictly, a property the version's shape
 * does not declare included. A row at N - 1 is upcast in memory alone: reading never writes, and the
 * row stays as it is until the Run next writes it, at N. Any other version, older or newer, is
 * refused, and the Run ends as `runtime_failed` (invariant 5), as it does on a deploy that goes back
 * from N to N - 1.
 *
 * To move a table to version N:
 *
 * - Its `previous` is the shape it had at N - 1, as a FROZEN, STANDALONE Effect Schema: a copy that
 *   names every field, literal and nested shape itself. It never refers to a live schema, the
 *   core's included (`LifecycleTimer`, `runtimeEndReasons`), nor to the table's current one: that
 *   one would move with the next change, and refuse the very rows it is kept for, or accept rows
 *   no release wrote.
 * - Its `upcast` is pure: it makes the current content from the previous alone.
 * - The `previous` it had, at N - 2, leaves with it: deploy it once no Run that the release before
 *   last started is still in progress. A table past version 1 always has a `previous`: the codec
 *   refuses to be made without one. The rows a settled Run leaves, kept for days, may stop
 *   decoding then, and the Run is told of no more all the same (`run_settled` in `store.ts`).
 *
 * Piece: host
 * Implements: none
 */
import { Option, Schema } from "effect";

/** One version of a table's content: its number, and the shape its rows hold at it. */
type Version<Content> = Readonly<{ version: number; schema: Schema.Codec<Content, unknown> }>;

/** The version before the current one, whose content `upcast` turns into the current one's. */
type PreviousVersion<Previous, Content> = Version<Previous> &
  Readonly<{ upcast: (previous: Previous) => Content }>;

export type RollingCodec<Content> = Readonly<{
  /** The version it writes, and that version's shape. */
  current: Version<Content>;
  /** The row holding `content`, at the current version. */
  encode: (content: Content) => string;
  /** What a row holds, upcast in memory when it is at the previous version; a refused row throws. */
  decode: (row: string) => Content;
  /** Why `decode` refuses a row, in the terms of the version the row claims. */
  refusalOf: (row: string) => string;
}>;

const strict = { onExcessProperty: "error" } as const;

/** A stored row's shape: its JSON, naming its kind and version, with its content. */
export const versionedRow = <Content>(
  name: string,
  { version, schema }: Version<Content>,
): Schema.Codec<Readonly<{ kind: string; version: number; value: Content }>, string> =>
  Schema.fromJsonString(
    Schema.Struct({
      kind: Schema.Literal(name),
      version: Schema.Literal(version),
      value: schema,
    }),
  );

/** A row read only for the version it claims: any other content is left unread. */
const Claimed = Schema.fromJsonString(
  Schema.Struct({ version: Schema.optional(Schema.Union([Schema.Number, Schema.String])) }),
);

const decodeClaimed = Schema.decodeUnknownOption(Claimed);

/** A version's text as a row may claim it: a whole number's numeral, at most 16 digits. */
const wholeNumeral = /^-?\d{1,16}$/u;

/**
 * The version a row claims, read without trusting the rest of the row: its numeral when it is a
 * whole number, as a JSON number or as a numeral's text; `unknown` for a row that names none, or
 * that is not a JSON object; and `invalid` for any other value, whose text, which may be anything a
 * corrupted row holds, a participant's words included, is never repeated (#230).
 */
export const claimedVersion = (row: string): string =>
  Option.match(decodeClaimed(row), {
    onNone: () => "unknown",
    onSome: ({ version }) => {
      if (version === undefined) return "unknown";
      const text =
        typeof version === "number" && Number.isSafeInteger(version) ? String(version) : version;

      return typeof text === "string" && wholeNumeral.test(text) ? text : "invalid";
    },
  });

/** Refuses a version that is not a whole number from 1 on, the version each table starts at. */
function requireVersion(name: string, version: number) {
  if (!Number.isSafeInteger(version) || version < 1)
    throw new RangeError(`${name}: a stored version is a whole number from 1, not ${version}`);
}

/**
 * The codec of the table `name`: `current` is the version it writes, and `previous`, once the table
 * has moved from version 1, the one right before it, which it still reads. A table past version 1
 * with no `previous` is refused as it is made: it would drop the rows of the release before it,
 * which a Run in progress over the deploy still holds.
 */
export function rollingCodec<Content, Previous = never>({
  name,
  current,
  previous,
}: Readonly<{
  name: string;
  current: Version<Content>;
  previous?: PreviousVersion<Previous, Content>;
}>): RollingCodec<Content> {
  requireVersion(name, current.version);

  if (current.version > 1 && previous === undefined)
    throw new RangeError(
      `${name}: version ${current.version} still reads the rows of version ${current.version - 1}, so it needs that version as its previous`,
    );
  const row = versionedRow(name, current);
  const encodeRow = Schema.encodeSync(row);
  const decodeCurrent = Schema.decodeUnknownSync(row, strict);

  /** Reads a row that claims the previous version; null for a table still at its first. */
  const decodePrevious = previous === undefined ? null : reading(name, current, previous);

  // The version a row claims chooses the one shape it is read by, so that its refusal speaks of the
  // fields of the version it was written at.
  const decode = (stored: string): Content =>
    decodePrevious !== null && claimedVersion(stored) === String(current.version - 1)
      ? decodePrevious(stored)
      : decodeCurrent(stored).value;

  return {
    current,
    encode: (content) => encodeRow({ kind: name, version: current.version, value: content }),
    decode,
    refusalOf: (stored) => {
      try {
        decode(stored);

        return "accepted";
      } catch (refusal) {
        return String(refusal);
      }
    },
  };
}

/** How a row at the previous version is read: strictly, by that version's shape, then upcast. */
function reading<Content, Previous>(
  name: string,
  current: Version<Content>,
  previous: PreviousVersion<Previous, Content>,
): (stored: string) => Content {
  requireVersion(name, previous.version);

  if (previous.version !== current.version - 1)
    throw new RangeError(
      `${name}: version ${current.version} reads the rows of version ${current.version - 1} alone, not of ${previous.version}`,
    );
  const decodeRow = Schema.decodeUnknownSync(versionedRow(name, previous), strict);

  return (stored) => previous.upcast(decodeRow(stored).value);
}
