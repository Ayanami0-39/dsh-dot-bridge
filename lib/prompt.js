/**
 * Model normalization and prompt construction for OpenAI Dot over Slack.
 * Supports all models and reasoning efforts available in Dot via open pass-through
 * plus optional shorthand aliases.
 */

export const BUILTIN_MODEL_ALIASES = Object.freeze({
  'astra': { model: 'GPT-6.3 Astra' },
  'gpt-6.3-astra': { model: 'GPT-6.3 Astra' },
  '6.3-astra': { model: 'GPT-6.3 Astra' },
  'astra-ultra': { model: 'GPT-6.3 Astra', reasoningEffort: 'ultra' },
  'astra-max': { model: 'GPT-6.3 Astra', reasoningEffort: 'max' },
  'astra-high': { model: 'GPT-6.3 Astra', reasoningEffort: 'high' },
  'gpt-6.2': { model: 'GPT-6.2' },
  '6.2': { model: 'GPT-6.2' },
  'sol': { model: 'GPT-6.1 Sol' },
  'gpt-6.1-sol': { model: 'GPT-6.1 Sol' },
  'gpt-5.4': { model: 'GPT-5.4' },
  'o3': { model: 'o3' },
  'o4-mini': { model: 'o4-mini' },
});

const EFFORT_LABELS = Object.freeze({
  ultra: 'Ultra',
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
 * Any model name or effort string not in the alias table is passed through verbatim,
 * so every model available in Dot (current or future) can be selected without updating the plugin.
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
  const resolvedEffort = isAutoEffort
    ? 'auto'
    : (EFFORT_LABELS[chosenEffort.toLowerCase()] ?? chosenEffort);

  const displayLabel = resolvedModel === 'auto'
    ? (resolvedEffort === 'auto' ? 'Dot 自动选择模型' : `Dot 自动选择模型（推理档位：${resolvedEffort}）`)
    : (resolvedEffort === 'auto' ? resolvedModel : `${resolvedModel} ${resolvedEffort}`);

  return {
    model: resolvedModel,
    reasoningEffort: resolvedEffort,
    displayLabel,
  };
}

/**
 * Build the Slack message prompt sent to OpenAI Dot.
 */
export function buildDotPrompt({
  task,
  model = 'auto',
  reasoningEffort = 'auto',
  displayLabel,
  mode = 'subagent',
  workdir,
  resultPath,
  donePath,
  readOnly = false,
  delivery = 'file',
  dotMention = '',
  taskId,
}) {
  const lines = [];
  const mention = cleanString(dotMention);
  const modelText = displayLabel || (model === 'auto' ? '' : `${model}${reasoningEffort && reasoningEffort !== 'auto' ? ` ${reasoningEffort}` : ''}`);

  if (mode === 'subagent') {
    const modelClause = model !== 'auto'
      ? `使用 ${modelText} 模型`
      : (reasoningEffort !== 'auto' ? `使用 ${reasoningEffort} 推理档位` : '使用合适的模型');
    const header = `${mention ? `${mention} ` : ''}连接我的本地电脑，开一个子代理，${modelClause}完成下面任务。`;
    lines.push(header);
  } else {
    const modelClause = model !== 'auto'
      ? `请使用 ${modelText} 模型`
      : (reasoningEffort !== 'auto' ? `请使用 ${reasoningEffort} 推理档位` : '请');
    const header = `${mention ? `${mention} ` : ''}${modelClause}直接完成下面任务。`;
    lines.push(header);
  }

  lines.push('');
  lines.push('【执行要求】');
  if (workdir) {
    lines.push(`- 工作目录：${workdir}`);
  }
  if (readOnly) {
    lines.push('- 只读约束：不要修改项目已有文件，不要执行破坏性命令，仅输出分析结果。');
  }
  if (delivery !== 'slack' && resultPath && donePath) {
    lines.push(`- 结果回传：完成后将完整的最终回答（Markdown 格式）写入文件：${resultPath}`);
    lines.push(`- 完成标记：确认结果文件写入完成后，再创建空标记文件（或写入 DONE）：${donePath}`);
    lines.push('- 在文件开头简要注明本次实际使用的模型与推理档位，Slack 线程中简短确认已完成即可。');
  } else {
    lines.push('- 结果回传：请直接在本条 Slack 线程中回复完整的最终回答（Markdown 格式），并在开头注明本次实际使用的模型与推理档位。');
  }

  lines.push('');
  lines.push('【任务内容】');
  lines.push(String(task).trim());

  if (taskId) {
    lines.push('');
    lines.push(`[dsh-dot-bridge task_id=${taskId}]`);
  }

  return lines.join('\n');
}
