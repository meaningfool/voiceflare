/**
 * Compile-time cases for the proposal type: typechecking the tests fails if any of these
 * becomes expressible. Each case is labelled with the identifier it proves.
 *
 * Piece: designs/api (type cases)
 * Implements: none
 * Plan: ../../../../docs/plans/runtime-target-design.md#decisions
 */
import type { ProposalOf } from "./proposal.ts";

type Proposal = ProposalOf<never>;

// D3 · moves and a request together are not a proposal
export const movesAndRequest: Proposal = {
  kind: "moves",
  moves: [],
  // @ts-expect-error A proposal carries moves or one request, never both.
  request: { kind: "fail", cause: "x" },
};

// D3 · a proposal carries one request, not a list of them
export const twoRequests: Proposal = {
  kind: "request",
  // @ts-expect-error Exactly one request.
  request: [
    { kind: "fail", cause: "x" },
    { kind: "fail", cause: "y" },
  ],
};

// D12 · a Design's close names no end reason
export const closeWithReason: Proposal = {
  kind: "request",
  request: {
    kind: "close",
    farewell: { kind: "none" },
    // @ts-expect-error The Lifecycle sets the end reason from the cause; a Design never does.
    endReason: "agent_requested_end",
  },
};

// D3 · the only requests are close and fail
export const otherRequest: Proposal = {
  kind: "request",
  // @ts-expect-error There are exactly two requests.
  request: { kind: "stop" },
};
