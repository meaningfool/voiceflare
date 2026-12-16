import { describe, expect, it } from "vitest";
import type { CascadeCommand, ReplyRequest } from "../../executions/cascade/messages.ts";
import { throughCascadeGate } from "./cascadeGate.ts";

const finish = { name: "finish", description: "<finish>" };

/** A reply asked for once the participant spoke: the only kind Carry out offers tools to. */
const answer: ReplyRequest = {
  instructions: "<instructions>",
  history: [
    { role: "agent", text: "<opening>" },
    { role: "participant", text: "<answer>" },
  ],
  tools: [finish],
};

const respond = (request: ReplyRequest): CascadeCommand => ({
  op: "respond",
  outputId: "reply-2",
  request,
});

describe("the voice Gate's test options at Cascade's edge", () => {
  it("noTools asks the model for every reply with no tools, the instructions and the conversation unchanged", () => {
    expect(throughCascadeGate(respond(answer), { noTools: true })).toEqual(
      respond({ ...answer, tools: [] }),
    );
    // The opening is offered none already, and stays so.
    const opening = { instructions: "<instructions>", history: [], tools: [] };
    expect(throughCascadeGate(respond(opening), { noTools: true })).toEqual(respond(opening));
  });

  it("noTools changes no other command", () => {
    const others: readonly CascadeCommand[] = [
      { op: "say", outputId: "closing", text: "<farewell>" },
      { op: "listen" },
      { op: "cancel_output", outputId: "reply-2" },
    ];

    expect(others.map((command) => throughCascadeGate(command, { noTools: true }))).toEqual(others);
  });

  it("without the option, a reply's tools reach the model", () => {
    expect(throughCascadeGate(respond(answer), null)).toEqual(respond(answer));
    expect(throughCascadeGate(respond(answer), { noTools: false })).toEqual(respond(answer));
  });
});
