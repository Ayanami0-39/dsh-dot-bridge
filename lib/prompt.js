/**
 * Model normalization and prompt construction for OpenAI Dot (Email / Slack CDP / Slack API).
 * Supports all models and reasoning efforts available in Dot via open pass-through
 * plus optional shorthand aliases, in both cloud (desktop-free) and local execution modes.
 */

export const BUILTIN_MODEL_ALIASES = Object.freeze({
  'astra': { model: 'GPT-6.3 Astra' },
  'gpt-6.3-astra': { model: 'GPT-6.3 Astra' },
  '6.3-astra': { model: 'GPT-6.3 Astra' },
  'astra-ultra': { model: 'GPT-6.3 Astra', reasoningEffort: 'ultra' },
  'astra-persistent': { model: 'GPT-6.3 Astra', reasoningEffort: 'persistent' },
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
 * Build the message prompt sent to OpenAI Dot.
 */
export function buildDotPrompt({
  task,
  model = 'auto',
  reasoningEffort = 'auto',
  displayLabel,
  mode = 'subagent',
  execution = 'local',
  transport = 'email',
  workdir,
  resultPath,
  donePath,
  readOnly = false,
  delivery = 'file',
  dotMention = '',
  taskId,
  nonce,
}) {
  const lines = [];
  const mention = transport === 'email' ? '' : cleanString(dotMention);
  const modelText = displayLabel || (model === 'auto' ? '' : `${model}${reasoningEffort && reasoningEffort !== 'auto' ? ` ${reasoningEffort}` : ''}`);
  const isCloud = execution === 'cloud' || delivery === 'email';
  const usesFile = !isCloud && delivery !== 'slack' && Boolean(resultPath && donePath);

  if (mode === 'subagent') {
    const modelClause = model !== 'auto'
      ? `使用 ${modelText} 模型`
      : (reasoningEffort !== 'auto' ? `使用 ${reasoningEffort} 推理档位` : '使用合适的模型');
    const header = isCloud
      ? `${mention ? `${mention} ` : ''}请启动一个云端原生子代理，${modelClause}完成下面任务（无需连接本地电脑）。`
      : `${mention ? `${mention} ` : ''}连接我的本地电脑，启动一个原生子代理，${modelClause}完成下面任务。`;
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
  if (!isCloud && workdir && (mode === 'subagent' || usesFile)) {
    lines.push(`- 工作目录：${workdir}`);
  }
  if (readOnly && !isCloud) {
    lines.push('- 只读约束：不需要强制只读沙箱开关，但请严格不要修改任何现有项目源码，不要执行破坏性命令，仅输出分析结果并写入下方指定交接文件。');
  } else if (readOnly && isCloud) {
    lines.push('- 只读约束：纯分析任务，不要修改外部状态或发起写入操作。');
  }

  const beginLine = taskId
    ? `DSH-BEGIN v=1 task=${taskId}${nonce ? ` nonce=${nonce}` : ''}`
    : '';
  const endLine = taskId
    ? `DSH-END task=${taskId}${nonce ? ` nonce=${nonce}` : ''}`
    : '';

  if (usesFile) {
    lines.push(`- 原子回传：先将完整的最终回答（Markdown 格式）完整写入临时文件 ${resultPath}.tmp，确认落盘后重命名为 ${resultPath}。`);
    lines.push(`- 完成标记：确认结果文件就绪后，再创建完成标记文件 ${donePath}，内容写入：DONE ${taskId || ''}`.trim());
    lines.push('- 开头说明：在结果文件开头注明是否由子代理执行及实际使用的模型与推理档位；若启动子代理失败请直接说明原样报错，不要静默换模型。');
    if (transport === 'email' && beginLine) {
      lines.push(`- 离线兜底：若本地电脑离线无法写入文件，请直接回复本邮件并在首尾分别单独一行包裹 ${beginLine} 与 ${endLine}，说明离线原因或给出云端结果。`);
    } else if (transport !== 'email') {
      lines.push('- 线程反馈：Slack 线程中只需简短确认状态即可。');
    }
  } else if (delivery === 'email' || transport === 'email') {
    lines.push('- 邮件回传：请直接回复本邮件给出完整的最终回答（纯文本 Markdown），不要要求写入本地文件。');
    lines.push('- 开头说明：在正文开头注明是否由原生子代理执行及平台接受的模型与推理档位；若启动失败请原样报告错误，不要静默降级。');
    if (beginLine) {
      lines.push(`- 结构包裹：最终回答首行与末行请分别单独输出：\n${beginLine}\n...最终回答正文...\n${endLine}`);
    }
  } else {
    lines.push('- 结果回传：请直接在本条线程中回复完整的最终回答（Markdown 格式），在开头注明实际使用的模型与推理档位。');
    if (taskId) {
      lines.push(`- 终态标记：最终回答末尾请单独一行附上 [dsh-dot-bridge final task_id=${taskId}]。`);
    }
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
