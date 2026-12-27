import type { ModelOption, ModelsResponse } from './protocol.js';

/** Title of the "no model selected" option, and of the model chip in that state. */
export const DEFAULT_MODEL_TITLE = 'Default';

/** Second line of the "Default" option. `nativeModel` is the native agent's configured model. */
export function defaultModelDescription(
  response: ModelsResponse | null | undefined,
  nativeModel?: string,
): string {
  return (
    response?.defaultModel?.description ??
    (nativeModel ? `Currently ${nativeModel}` : 'Chosen by the agent')
  );
}

/** Models to offer: the entry equivalent to "Default" is listed only while it is selected. */
export function visibleModels(
  response: ModelsResponse | null | undefined,
  selected?: string,
): ModelOption[] {
  const hidden = response?.defaultModel?.equivalentValue;
  return (response?.models ?? []).filter((m) => m.value !== hidden || m.value === selected);
}
