import type {
  LabCascadeProviderOption as ProviderOption,
  LabCascadeProviderOptions as ProviderOptions,
} from "../../../../worker/shared/contracts/labApi.ts";
import { requestLab, type LabFetch } from "./labApiClient";

/**
 * The Cascade providers Lab offers, as Lab's Worker reads them from Cascade's own declarations:
 * one list per component, in registration order, each provider with the settings it declares a
 * closed list of values for, the numeric settings the page offers with their values or limits,
 * and its default for each, and, where its voices each speak one language, its voices by
 * language.
 */
export const labCascadeComponents = ["speechInput", "languageModel", "speechOutput"] as const;

export type LabCascadeComponent = (typeof labCascadeComponents)[number];

/** The provider settings Lab offers, where a provider declares a closed list of values. */
export const labCascadeListedSettings = ["model", "voice"] as const;

export type LabCascadeListedSetting = (typeof labCascadeListedSettings)[number];

/**
 * The numeric provider settings Lab offers where a provider declares them: Gradium speech input's
 * turn rule, which the user tunes by ear.
 */
export const labCascadeNumberSettings = ["turnHorizon", "turnThreshold", "turnSteps"] as const;

export type LabCascadeNumberSetting = (typeof labCascadeNumberSettings)[number];

/**
 * One provider a component can run on: each listed setting's values, each numeric setting's
 * values or limits, and the provider's default for each.
 */
export type LabCascadeProviderOption = typeof ProviderOption.Type;

/** One numeric setting as a provider declares it: its closed list of values, or its limits. */
export type LabCascadeNumberSettingOption = NonNullable<
  LabCascadeProviderOption["numbers"][LabCascadeNumberSetting]
>;

export type LabCascadeProviderOptions = typeof ProviderOptions.Type;

export function createLabCascadeProviderOptionsStore(baseUrl: string, fetchImpl?: LabFetch) {
  return {
    load: () =>
      requestLab(baseUrl, "GET /_api/cascade-providers", (lab) => lab.runtime.cascadeProviders(), {
        fetchImpl,
      }),
  };
}

export type LabCascadeProviderOptionsStore = ReturnType<
  typeof createLabCascadeProviderOptionsStore
>;
