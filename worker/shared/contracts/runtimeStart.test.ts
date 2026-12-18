import { providerLedRealtimeSelection } from "./conversationSelection.ts";
import { createProviderLedInput } from "../../runtime/testing/providerLedSamples.ts";
import { describe, expect, it } from "vitest";

import { parseRuntimeStartRequest } from "./runtimeStart";
import {
  buildRuntimeStartRequest,
  type RuntimeStartInput,
} from "../testing/runtimeStartRequests.ts";

/** Execution settings as a Start carries them: opaque here, only the execution reads them. */
const executionSettings = { model: "any-model", nested: { voice: "any-voice" }, cap: "inf" };

const applicationInput = {
  selection: providerLedRealtimeSelection,
  runId: "response_1",
  profile: "realtime-v1",
  connection: { exchangeId: "exchange_1", input: { sdp: "v=0" } },
  agentInput: createProviderLedInput("  Sample prompt.  "),
  startupExpiresAt: 30_000,
  executionSettings,
  language: "en",
} satisfies RuntimeStartInput;

const labInput = {
  runId: "lab_1",
  profile: "realtime-v1",
  connection: { exchangeId: "exchange_1", input: { sdp: "v=0" } },
  selection: providerLedRealtimeSelection,
  agentInput: createProviderLedInput("Use this raw Lab instruction."),
  startupExpiresAt: 30_000,
  executionSettings,
  language: "fr",
} satisfies RuntimeStartInput;

describe("Runtime start contract", () => {
  it("carries raw Lab Agent input unchanged without interpreting tool fields", () => {
    const agentInput = { finishToolDescription: 42, futureAgentField: [true, null] };
    const request = buildRuntimeStartRequest({ ...labInput, agentInput });
    expect(parseRuntimeStartRequest(request)).toEqual({ ok: true, value: request });
    expect(request.execution).toEqual({
      agentInput,
    });
  });

  it("carries opaque Agent/connection input and rejects malformed or inherited common identity fields", () => {
    const current = {
      selection: providerLedRealtimeSelection,
      runId: "run_probe",
      profile: "probe",
      connection: { exchangeId: "first", input: { challenge: 17 } },
      execution: { agentInput: { question: "What changed?" } },
      startupExpiresAt: 30000,
      executionSettings: {},
      language: "en",
    };

    expect(parseRuntimeStartRequest(current)).toEqual({ ok: true, value: current });

    for (const connection of [
      { input: { challenge: 17 } },
      { exchangeId: 42 },
      { exchangeId: "first", extra: true },
    ])
      expect(parseRuntimeStartRequest({ ...current, connection })).toMatchObject({ ok: false });
    const inherited = { input: { challenge: 17 } };
    Object.setPrototypeOf(inherited, { exchangeId: "first" });
    expect(parseRuntimeStartRequest({ ...current, connection: inherited })).toMatchObject({
      ok: false,
    });
    const { profile, ...inheritedProfile } = current;
    Object.setPrototypeOf(inheritedProfile, { profile });
    expect(parseRuntimeStartRequest(inheritedProfile)).toMatchObject({ ok: false });
  });

  it("refuses a Start that names a delivery target: Runtime gives each Start its one application's", () => {
    const request = buildRuntimeStartRequest(applicationInput);

    for (const deliveryTarget of [
      { integration: "lab", context: { runId: request.runId } },
      { integration: "test", context: { form: "f_1" } },
      null,
    ])
      expect(parseRuntimeStartRequest({ ...request, deliveryTarget })).toEqual({
        ok: false,
        error: "invalid_runtime_start_request",
      });
  });

  it("carries execution settings as opaque data that only the selected execution reads, and refuses a Start without them", () => {
    const lab = buildRuntimeStartRequest(labInput);
    expect(parseRuntimeStartRequest(lab)).toEqual({ ok: true, value: lab });
    expect(lab.executionSettings).toEqual(executionSettings);
    const { executionSettings: _settings, ...withoutSettings } = lab;

    for (const refused of [withoutSettings, { ...lab, executionSettings: Number.NaN }])
      expect(parseRuntimeStartRequest(refused)).toEqual({
        ok: false,
        error: "invalid_execution_settings",
      });
  });
  it("carries the Run's interruption setting as one of its two values, and none when the application sends none", () => {
    for (const interruption of ["allowed", "not_allowed"] as const) {
      const lab = buildRuntimeStartRequest({ ...labInput, interruption });
      expect(lab.interruption).toBe(interruption);
      expect(parseRuntimeStartRequest(JSON.parse(JSON.stringify(lab)))).toEqual({
        ok: true,
        value: lab,
      });
    }

    const application = buildRuntimeStartRequest(applicationInput);
    expect(application).not.toHaveProperty("interruption");

    for (const interruption of ["sometimes", true, null, { allowed: true }])
      expect(parseRuntimeStartRequest({ ...application, interruption })).toEqual({
        ok: false,
        error: "invalid_interruption",
      });
    const inherited = { ...application };
    Object.setPrototypeOf(inherited, { interruption: "allowed" });
    expect(parseRuntimeStartRequest(inherited)).toMatchObject({ ok: false });
  });
  it("carries an optional silence limit, in whole milliseconds from 1 to one day", () => {
    const application = buildRuntimeStartRequest(applicationInput);
    expect(application).not.toHaveProperty("silenceLimitMs");

    for (const silenceLimitMs of [1, 120_000, 86_400_000])
      expect(parseRuntimeStartRequest({ ...application, silenceLimitMs })).toEqual({
        ok: true,
        value: { ...application, silenceLimitMs },
      });

    for (const silenceLimitMs of [0, -1, 1.5, 86_400_001, "120000", null, Number.NaN])
      expect(parseRuntimeStartRequest({ ...application, silenceLimitMs })).toEqual({
        ok: false,
        error: "invalid_silence_limit",
      });
  });

  it("carries the participant's language as any language tag, whose support only the execution decides, and refuses a Start without one", () => {
    for (const language of ["en", "fr", "fr-FR", "EN", "de", "zh-Hant-TW", "yue"]) {
      const lab = buildRuntimeStartRequest({ ...labInput, language });
      expect(lab.language).toBe(language);
      expect(parseRuntimeStartRequest(JSON.parse(JSON.stringify(lab)))).toEqual({
        ok: true,
        value: lab,
      });
    }

    const application = buildRuntimeStartRequest(applicationInput);
    const { language: _language, ...withoutLanguage } = application;
    expect(parseRuntimeStartRequest(withoutLanguage)).toEqual({
      ok: false,
      error: "invalid_language",
    });

    // A value that is no language tag, a word such as `english` included, is refused alike.
    for (const language of [
      "",
      "english",
      "français",
      "e",
      "en-",
      "en_US",
      "en-toolongsubtag",
      42,
      null,
      ["fr"],
    ])
      expect(parseRuntimeStartRequest({ ...application, language })).toEqual({
        ok: false,
        error: "invalid_language",
      });
    const inherited = { ...withoutLanguage };
    Object.setPrototypeOf(inherited, { language: "fr" });
    expect(parseRuntimeStartRequest(inherited)).toMatchObject({ ok: false });
  });

  it("refuses a reasoning effort named beside the execution settings: it is a setting of the executions that take one", () => {
    const application = buildRuntimeStartRequest(applicationInput);

    for (const reasoningEffort of ["low", null])
      expect(parseRuntimeStartRequest({ ...application, reasoningEffort })).toEqual({
        ok: false,
        error: "invalid_runtime_start_request",
      });
  });

  it("carries the Start's creation time for both applications", () => {
    for (const request of [
      buildRuntimeStartRequest({ ...applicationInput, createdAt: 1_700_000_000_123 }),
      buildRuntimeStartRequest({ ...labInput, createdAt: 1_700_000_000_123 }),
    ]) {
      expect(request).toMatchObject({ createdAt: 1_700_000_000_123 });
      expect(parseRuntimeStartRequest(JSON.parse(JSON.stringify(request)))).toEqual({
        ok: true,
        value: request,
      });

      for (const createdAt of ["1700000000123", null, 1.5])
        expect(parseRuntimeStartRequest({ ...request, createdAt })).toMatchObject({ ok: false });
    }
  });

  it("checks missing and nested fields on otherwise valid JSON requests", () => {
    const request = buildRuntimeStartRequest(applicationInput);
    // Timestamp omission keeps the existing optional-start contract.
    expect(parseRuntimeStartRequest(JSON.parse(JSON.stringify(request)))).toEqual({
      ok: true,
      value: request,
    });
    const { runId: _runId, ...missingRunId } = request;

    const invalidRequests = [
      missingRunId,
      { ...request, createdAt: { value: 123 } },
      { ...request, execution: { eventName: "Event" } },
      { ...request, diagnosticsContext: { surface: "test", extra: true } },
    ];

    for (const invalid of invalidRequests) {
      expect(parseRuntimeStartRequest(JSON.parse(JSON.stringify(invalid)))).toMatchObject({
        ok: false,
      });
    }
  });

  it("rejects inherited selection identity at the actual Start ingress", () => {
    const request = buildRuntimeStartRequest(applicationInput);
    const conversation = { id: providerLedRealtimeSelection.conversation.id };
    Object.setPrototypeOf(conversation, { version: 1 });
    expect(
      parseRuntimeStartRequest({ ...request, selection: { ...request.selection, conversation } }),
    ).toMatchObject({ ok: false });
  });

  it("rejects inherited fields at the request and nested execution ingress", () => {
    const request = buildRuntimeStartRequest(applicationInput);

    for (const field of [
      "runId",
      "profile",
      "connection",
      "selection",
      "execution",
      "startupExpiresAt",
    ] as const) {
      const { [field]: inheritedValue, ...inherited } = request;
      Object.setPrototypeOf(inherited, { [field]: inheritedValue });
      expect(parseRuntimeStartRequest(inherited)).toMatchObject({ ok: false });
    }

    for (const field of ["agentInput"] as const) {
      const execution = { agentInput: applicationInput.agentInput };
      const { [field]: inheritedValue, ...inherited } = execution;
      Object.setPrototypeOf(inherited, { [field]: inheritedValue });
      expect(parseRuntimeStartRequest({ ...request, execution: inherited })).toMatchObject({
        ok: false,
      });
    }

    const inheritedDiagnostics: unknown = Object.create({ surface: "test" });
    expect(
      parseRuntimeStartRequest({ ...request, diagnosticsContext: inheritedDiagnostics }),
    ).toMatchObject({ ok: false });
    const inheritedRequest = { ...request };
    Object.setPrototypeOf(inheritedRequest, { extra: true });
    expect(parseRuntimeStartRequest(inheritedRequest)).toMatchObject({ ok: false });
    const inheritedExecution = { ...request.execution };
    Object.setPrototypeOf(inheritedExecution, { extra: true });
    expect(parseRuntimeStartRequest({ ...request, execution: inheritedExecution })).toMatchObject({
      ok: false,
    });
  });

  it("requires expiry at the actual Start ingress for both applications", () => {
    for (const request of [
      buildRuntimeStartRequest(applicationInput),
      buildRuntimeStartRequest(labInput),
    ]) {
      const { startupExpiresAt: _expiry, ...missingExpiry } = request;
      expect(parseRuntimeStartRequest(missingExpiry)).toMatchObject({ ok: false });
    }
  });

  it.each([
    { startupExpiresAt: "30000" },
    { startupExpiresAt: null },
    { startupExpiresAt: 1.5 },
    { startupExpiresAt: -1 },
    { startupExpiresAt: { value: 30_000 } },
  ])("rejects malformed application startup fields %j", (fields) => {
    const request = buildRuntimeStartRequest(applicationInput);
    expect(parseRuntimeStartRequest({ ...request, ...fields })).toMatchObject({ ok: false });
  });

  it("packages both applications into one execution envelope and preserves authored strings", () => {
    expect(buildRuntimeStartRequest(applicationInput)).toMatchObject({
      runId: "response_1",
      execution: { agentInput: applicationInput.agentInput },
    });
    expect(buildRuntimeStartRequest(labInput)).toEqual({
      selection: providerLedRealtimeSelection,
      runId: "lab_1",
      profile: "realtime-v1",
      connection: { exchangeId: "exchange_1", input: { sdp: "v=0" } },
      execution: { agentInput: labInput.agentInput },
      startupExpiresAt: 30_000,
      executionSettings,
      language: "fr",
    });

    expect(
      parseRuntimeStartRequest({
        selection: providerLedRealtimeSelection,
        runId: "  run_1  ",
        profile: "realtime-v1",
        connection: { exchangeId: "exchange_1", input: { sdp: "v=0" } },
        execution: { agentInput: { instructions: "  Preserve these authored instructions.  " } },
        startupExpiresAt: 30_000,
        executionSettings: { voice: "  marin  " },
        language: "en",
      }),
    ).toEqual({
      ok: true,
      value: {
        selection: providerLedRealtimeSelection,
        runId: "run_1",
        profile: "realtime-v1",
        connection: { exchangeId: "exchange_1", input: { sdp: "v=0" } },
        execution: { agentInput: { instructions: "  Preserve these authored instructions.  " } },
        startupExpiresAt: 30_000,
        executionSettings: { voice: "  marin  " },
        language: "en",
      },
    });
  });

  it("rejects unknown fields at every closed contract level", () => {
    expect(
      parseRuntimeStartRequest({
        selection: providerLedRealtimeSelection,
        runId: "run_1",
        profile: "realtime-v1",
        connection: { exchangeId: "exchange_1", input: { sdp: "v=0" } },
        execution: { agentInput: applicationInput.agentInput },
        executionSettings,
        language: "en",
        unexpected: true,
      }),
    ).toEqual({ ok: false, error: "invalid_runtime_start_request" });

    expect(
      parseRuntimeStartRequest({
        selection: providerLedRealtimeSelection,
        runId: "run_1",
        profile: "realtime-v1",
        connection: { exchangeId: "exchange_1", input: { sdp: "v=0" } },
        execution: { agentInput: { instructions: "Use this raw instruction." }, unexpected: true },
        executionSettings,
        language: "en",
      }),
    ).toEqual({ ok: false, error: "invalid_execution" });
  });

  it("rejects an execution without its agent input, or with input that is not JSON, and carries any JSON input", () => {
    const request = buildRuntimeStartRequest(labInput);

    for (const execution of [
      {},
      { agentInput: undefined },
      { agentInput: () => null },
      { agentInput: { value: Number.POSITIVE_INFINITY } },
    ])
      expect(parseRuntimeStartRequest({ ...request, execution })).toEqual({
        ok: false,
        error: "invalid_execution",
      });

    for (const agentInput of [null, 42, "literal", [], { future: [true, null] }]) {
      const current = { ...request, execution: { agentInput } };
      expect(parseRuntimeStartRequest(current)).toEqual({ ok: true, value: current });
    }
  });

  it("maps schema failures to stable Runtime errors", () => {
    const validExecution = { agentInput: applicationInput.agentInput };
    const valid = {
      selection: providerLedRealtimeSelection,
      runId: "run_1",
      profile: "realtime-v1",
      connection: { exchangeId: "exchange_1", input: { sdp: "v=0" } },
      execution: validExecution,
      executionSettings,
      language: "en",
    };

    expect(parseRuntimeStartRequest({ execution: validExecution })).toEqual({
      ok: false,
      error: "missing_run_id",
    });
    expect(parseRuntimeStartRequest({ runId: "run_1", executionSettings, language: "en" })).toEqual(
      { ok: false, error: "missing_execution" },
    );
    expect(parseRuntimeStartRequest({ ...valid, createdAt: 1.5 })).toEqual({
      ok: false,
      error: "invalid_runtime_timestamp",
    });
    expect(parseRuntimeStartRequest({ ...valid, diagnosticsContext: { surface: "   " } })).toEqual({
      ok: false,
      error: "invalid_diagnostics_context",
    });
  });
});
