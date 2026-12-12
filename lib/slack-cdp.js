/**
 * Background Slack Web sender via Chrome DevTools Protocol (CDP).
 * Sends a genuine human message (no bot_id) in an already-logged-in Slack tab
 * without stealing mouse focus or activating the browser window.
 * Uses Node 22 built-in fetch + global WebSocket (zero external dependencies).
 */

import { getChannelHistory } from './slack.js';

function cdpEval(wsUrl, expression, timeoutMs = 15000, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('CDP aborted'));
      return;
    }
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const id = 1;

    const timer = setTimeout(() => {
      finish(() => reject(new Error(`CDP evaluation timed out after ${timeoutMs}ms`)));
    }, timeoutMs);

    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { ws.close(); } catch { /* ignore */ }
      fn();
    };

    const onAbort = () => finish(() => reject(new Error('CDP evaluation aborted')));
    signal?.addEventListener('abort', onAbort, { once: true });

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: {
          expression,
          awaitPromise: true,
          returnByValue: true,
        },
      }));
    });

    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.id !== id) return;
        if (msg.error) {
          finish(() => reject(new Error(`CDP error: ${msg.error.message || JSON.stringify(msg.error)}`)));
          return;
        }
        if (msg.result?.exceptionDetails) {
          const desc = msg.result.exceptionDetails.exception?.description
            || msg.result.exceptionDetails.text
            || 'Unknown JS exception';
          finish(() => reject(new Error(`Slack page script error: ${desc}`)));
          return;
        }
        finish(() => resolve(msg.result?.result?.value));
      } catch (err) {
        finish(() => reject(err));
      }
    });

    ws.addEventListener('error', () => {
      finish(() => reject(new Error('Failed to connect to Chrome CDP WebSocket.')));
    });
  });
}

export async function findSlackCdpTarget({ cdpUrl = 'http://127.0.0.1:9222', channelId = '', fetchImpl = fetch, signal } = {}) {
  const base = String(cdpUrl || 'http://127.0.0.1:9222').replace(/\/+$/, '');
  const res = await fetchImpl(`${base}/json/list`, { signal });
  if (!res.ok) {
    throw new Error(`CDP target discovery failed: HTTP ${res.status} at ${base}/json/list`);
  }
  const targets = await res.json();
  if (!Array.isArray(targets)) {
    throw new Error('CDP /json/list returned unexpected payload');
  }
  const pages = targets.filter(t => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string');
  const exact = channelId
    ? pages.find(t => String(t.url || '').includes('app.slack.com/client/') && String(t.url || '').includes(channelId))
    : null;
  if (exact) return exact;

  const anySlack = pages.find(t => String(t.url || '').includes('app.slack.com/client/'));
  if (anySlack) return anySlack;

  throw new Error(
    `No logged-in Slack tab found at ${base}. Start Chrome with --remote-debugging-port=9222 and open the Dot DM tab.`,
  );
}

/**
 * Inject and send a message in Slack's Quill composer via background CDP.
 * Optionally resolves the newly created message ts via Slack API conversations.history
 * so thread polling remains available.
 */
export async function sendSlackMessageViaCdp({
  cdpUrl = 'http://127.0.0.1:9222',
  channelId,
  text,
  taskId,
  token,
  fetchImpl = fetch,
  signal,
  timeoutMs = 15000,
} = {}) {
  const target = await findSlackCdpTarget({ cdpUrl, channelId, fetchImpl, signal });
  const sentAtSec = Date.now() / 1000;

  const payloadLiteral = JSON.stringify(String(text));
  const expectedChannelLiteral = JSON.stringify(String(channelId || ''));

  const expr = `(async () => {
    const expectedChannel = ${expectedChannelLiteral};
    if (expectedChannel && !location.href.includes(expectedChannel)) {
      return { ok: false, error: 'wrong_channel', url: location.href };
    }
    const editor = document.querySelector('[data-qa="message_input"] [contenteditable="true"]')
      || document.querySelector('.ql-editor[contenteditable="true"]');
    if (!editor) {
      return { ok: false, error: 'composer_not_found', url: location.href };
    }
    editor.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(editor);
    sel.removeAllRanges();
    sel.addRange(range);
    const text = ${payloadLiteral};
    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, text);
    } catch {}
    if (!inserted) {
      editor.textContent = text;
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    }
    await new Promise(r => setTimeout(r, 120));
    const sendBtn = document.querySelector('[data-qa="texty_send_button"]:not([aria-disabled="true"])');
    if (sendBtn) {
      sendBtn.click();
      return { ok: true, method: 'send_button', url: location.href };
    }
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    return { ok: true, method: 'enter_key', url: location.href };
  })()`;

  const evalRes = await cdpEval(target.webSocketDebuggerUrl, expr, timeoutMs, signal);
  if (!evalRes?.ok) {
    throw new Error(`Slack CDP send failed: ${evalRes?.error || 'unknown'} (tab=${evalRes?.url || target.url})`);
  }

  let messageTs = '';
  if (token && channelId) {
    // Poll briefly for the human message ts in conversations.history (read-only API works cleanly)
    for (let i = 0; i < 6; i++) {
      await new Promise(r => setTimeout(r, 400));
      try {
        const msgs = await getChannelHistory({
          token,
          channel: channelId,
          oldest: String(Math.floor(sentAtSec - 5)),
          limit: 10,
          signal,
          fetchImpl,
        });
        const hit = msgs.find(m =>
          m && !m.bot_id && typeof m.text === 'string'
          && (taskId ? m.text.includes(taskId) : m.text.trim() === String(text).trim()),
        );
        if (hit?.ts) {
          messageTs = hit.ts;
          break;
        }
      } catch {
        // Non-fatal: file handoff does not require messageTs.
      }
    }
  }

  return {
    channel: channelId || '',
    ts: messageTs,
    threadTs: messageTs,
    method: evalRes.method,
    tabUrl: evalRes.url || target.url,
  };
}
