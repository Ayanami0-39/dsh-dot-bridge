/**
 * Model normalization for OpenAI Dot via MCP Events relay.
 * Normalizes requested options and optional shorthand aliases. The relay
 * and Dot determine availability; no model selection is verified here.
 */

export const BUILTIN_MODEL_ALIASES = Object.freeze({
  'astra': { model: 'gpt-6.3-astra' },
  'gpt-6.3-astra': { model: 'gpt-6.3-astra' },
  '6.3-astra': { model: 'gpt-6.3-astra' },
  'astra-ultra': { model: 'gpt-6.3-astra', reasoningEffort: 'ultra' },
  'astra-persistent': { model: 'gpt-6.3-astra', reasoningEffort: 'persistent' },
  'astra-max': { model: 'gpt-6.3-astra', reasoningEffort: 'max' },
  'astra-high': { model: 'gpt-6.3-astra', reasoningEffort: 'high' },
  'gpt-6.2': { model: 'gpt-6.2' },
  '6.2': { model: 'gpt-6.2' },
  'sol': { model: 'gpt-6.1-sol' },
  'gpt-6.1-sol': { model: 'gpt-6.1-sol' },
  'gpt-5.4': { model: 'gpt-5.4' },
  'o3': { model: 'o3' },
  'o4-mini': { model: 'o4-mini' },
});

const DISPLAY_MODEL_NAMES = Object.freeze({
  'gpt-6.3-astra': 'GPT-6.3 Astra',
  'gpt-6.2': 'GPT-6.2',
  'gpt-6.1-sol': 'GPT-6.1 Sol',
  'gpt-5.4': 'GPT-5.4',
  'o3': 'o3',
  'o4-mini': 'o4-mini',
});

const EFFORT_LABELS = Object.freeze({
  ultra: 'Ultra',
  persistent: 'Persistent',
  max: 'Max',
  xhigh: 'XHigh',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  none: 'None',
});

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Normalize requested model and reasoning effort.
 * Any model name or effort string not in the alias table is passed through verbatim.
 */
export function normalizeModelSelection({
  model,
  reasoningEffort,
  defaultModel = 'gpt-6.3-astra',
  defaultReasoningEffort = 'ultra',
  customAliases = {},
} = {}) {
  const rawModel = cleanString(model) || cleanString(defaultModel);
  const rawEffort = cleanString(reasoningEffort);
  const fallbackEffort = cleanString(defaultReasoningEffort);

  const isAutoModel = !rawModel || rawModel.toLowerCase() === 'auto';
  let resolvedModel = isAutoModel ? 'auto' : rawModel;
  let aliasEffort = '';

  if (!isAutoModel) {
    const key = rawModel.toLowerCase();
    const customHit = customAliases && typeof customAliases === 'object'
      ? customAliases[key] ?? customAliases[rawModel]
      : undefined;

    if (typeof customHit === 'string' && customHit.trim()) {
      resolvedModel = customHit.trim();
    } else if (customHit && typeof customHit === 'object') {
      if (cleanString(customHit.model)) resolvedModel = cleanString(customHit.model);
      if (cleanString(customHit.reasoningEffort)) aliasEffort = cleanString(customHit.reasoningEffort);
    } else if (Object.hasOwn(BUILTIN_MODEL_ALIASES, key)) {
      resolvedModel = BUILTIN_MODEL_ALIASES[key].model;
      aliasEffort = BUILTIN_MODEL_ALIASES[key].reasoningEffort ?? '';
    }
  }

  const chosenEffort = rawEffort || aliasEffort || (isAutoModel ? 'auto' : fallbackEffort);
  const isAutoEffort = !chosenEffort || chosenEffort.toLowerCase() === 'auto';
  const resolvedEffort = isAutoEffort ? 'auto' : chosenEffort.toLowerCase();

  const prettyModel = DISPLAY_MODEL_NAMES[resolvedModel.toLowerCase()] ?? resolvedModel;
  const prettyEffort = EFFORT_LABELS[resolvedEffort] ?? chosenEffort;
  const displayLabel = resolvedModel === 'auto'
    ? (resolvedEffort === 'auto' ? 'auto' : `auto (${prettyEffort})`)
    : (resolvedEffort === 'auto' ? prettyModel : `${prettyModel} ${prettyEffort}`);

  return {
    model: resolvedModel,
    reasoningEffort: resolvedEffort,
    displayLabel,
  };
}
