/**
 * Low-latency result watcher for local handoff files and Slack thread replies.
 */

import { watch } from 'node:fs';
import { mkdir, readFile, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { getThreadReplies } from './slack.js';

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error(typeof signal?.reason === 'string' ? signal.reason : 'Dot delegation aborted');
  err.name = 'AbortError';
  return err;
}

async function readResultWithRetry(resultPath, attempts = 4, delayMs = 80) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const text = await readFile(resultPath, 'utf8');
      if (text.trim().length > 0) return text;
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, delayMs));
  }
  if (lastErr) throw lastErr;
  return '';
}

function pickLatestReply(messages, { rootTs, senderUserId }) {
  const candidates = messages.filter(m => {
    if (!m || typeof m.text !== 'string' || !m.text.trim()) return false;
    if (m.ts === rootTs) return false;
    // Exclude the user's own human messages unless marked as a bot message.
    if (senderUserId && m.user === senderUserId && !m.bot_id && m.subtype !== 'bot_message') {
      return false;
    }
    return true;
  });
  if (candidates.length === 0) return null;
  return candidates[candidates.length - 1];
}

/**
 * Wait for Dot's output via local handoff file and/or Slack thread reply.
 *
 * Delivery semantics:
 * - `file`: waits for `donePath` (sub-100ms via fs.watch + poll) or settled non-empty `resultPath`.
 * - `slack`: polls Slack thread replies until a non-sender reply settles.
 * - `auto`: in `subagent` mode waits for file first (avoids premature resolution on Dot's Slack ack)
 *   and falls back to the latest Slack thread reply only on timeout; in `direct` mode uses `slack`.
 */
export async function waitForDotResult({
  resultPath,
  donePath,
  delivery = 'file',
  mode = 'subagent',
  slack,
  timeoutMs = 600_000,
  pollIntervalMs = 500,
  fileSettleMs = 3000,
  slackPollIntervalMs = 3000,
  slackSettleMs = 4500,
  cleanup = false,
  signal,
}) {
  if (signal?.aborted) throw makeAbortError(signal);

  const effectiveDelivery = delivery === 'auto'
    ? (mode === 'direct' ? 'slack' : 'file-with-slack-timeout-fallback')
    : delivery;

  const useFile = effectiveDelivery === 'file' || effectiveDelivery === 'file-with-slack-timeout-fallback';
  const useSlack = effectiveDelivery === 'slack' || effectiveDelivery === 'file-with-slack-timeout-fallback';

  if (useFile && resultPath) {
    await mkdir(dirname(resultPath), { recursive: true });
  }

  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    let settled = false;
    let fsWatcher = null;
    let filePollTimer = null;
    let slackPollTimer = null;
    let timeoutTimer = null;
    let checkingFile = false;
    let checkingSlack = false;

    // File settle tracking (fallback if Dot writes resultPath without creating donePath)
    let lastFileSig = null;
    let lastFileChangeAt = 0;

    // Slack reply tracking
    let latestSlackReply = null;
    let latestSlackSig = null;
    let latestSlackChangeAt = 0;

    const cleanupResources = async () => {
      if (fsWatcher) {
        try { fsWatcher.close(); } catch { /* ignore */ }
        fsWatcher = null;
      }
      if (filePollTimer) { clearInterval(filePollTimer); filePollTimer = null; }
      if (slackPollTimer) { clearInterval(slackPollTimer); slackPollTimer = null; }
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      signal?.removeEventListener('abort', onAbort);
      if (cleanup && useFile) {
        await Promise.allSettled([
          resultPath ? unlink(resultPath) : Promise.resolve(),
          donePath ? unlink(donePath) : Promise.resolve(),
        ]);
      }
    };

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      void cleanupResources().finally(() => resolve({
        ...outcome,
        elapsedMs: Date.now() - startedAt,
      }));
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      void cleanupResources().finally(() => reject(err));
    };

    const onAbort = () => fail(makeAbortError(signal));
    signal?.addEventListener('abort', onAbort, { once: true });

    const checkFile = async () => {
      if (settled || checkingFile || !useFile || !resultPath) return;
      checkingFile = true;
      try {
        // 1. Fast path: completion marker exists
        if (donePath) {
          try {
            await stat(donePath);
            const content = await readResultWithRetry(resultPath);
            if (content.trim().length > 0) {
              finish({ source: 'file', content, resultPath });
              return;
            }
          } catch { /* donePath not yet created */ }
        }

        // 2. Settle fallback: resultPath exists, non-empty, unchanged for fileSettleMs
        try {
          const st = await stat(resultPath);
          if (st.isFile() && st.size > 0) {
            const sig = `${st.size}:${st.mtimeMs}`;
            const now = Date.now();
            if (sig !== lastFileSig) {
              lastFileSig = sig;
              lastFileChangeAt = now;
            } else if (now - lastFileChangeAt >= fileSettleMs) {
              const content = await readResultWithRetry(resultPath, 2, 50);
              if (content.trim().length > 0) {
                finish({ source: 'file-settled', content, resultPath });
                return;
              }
            }
          }
        } catch { /* resultPath not yet created */ }
      } finally {
        checkingFile = false;
      }
    };

    const checkSlack = async () => {
      if (settled || checkingSlack || !useSlack || !slack?.token || !slack?.channel || !slack?.threadTs) return;
      checkingSlack = true;
      try {
        const messages = await getThreadReplies({
          token: slack.token,
          channel: slack.channel,
          ts: slack.threadTs,
          oldest: slack.afterTs,
          signal,
          fetchImpl: slack.fetchImpl,
        });
        const reply = pickLatestReply(messages, {
          rootTs: slack.afterTs || slack.threadTs,
          senderUserId: slack.senderUserId,
        });
        if (reply) {
          const sig = `${reply.ts}:${reply.text.length}`;
          const now = Date.now();
          latestSlackReply = reply;
          if (sig !== latestSlackSig) {
            latestSlackSig = sig;
            latestSlackChangeAt = now;
          } else if (effectiveDelivery === 'slack' && now - latestSlackChangeAt >= slackSettleMs) {
            finish({ source: 'slack', content: reply.text, replyTs: reply.ts });
          }
        }
      } catch {
        // Slack polling errors are non-fatal while waiting for file or next poll.
      } finally {
        checkingSlack = false;
      }
    };

    if (useFile && resultPath) {
      try {
        fsWatcher = watch(dirname(resultPath), { persistent: false }, () => {
          void checkFile();
        });
        fsWatcher.on('error', () => {
          // Polling timer continues seamlessly.
        });
      } catch {
        // Fallback to polling only.
      }
      filePollTimer = setInterval(() => { void checkFile(); }, pollIntervalMs);
      void checkFile();
    }

    if (useSlack && slack?.token) {
      slackPollTimer = setInterval(() => { void checkSlack(); }, slackPollIntervalMs);
      if (effectiveDelivery === 'slack') { void checkSlack(); }
    }

    timeoutTimer = setTimeout(() => {
      if (effectiveDelivery === 'file-with-slack-timeout-fallback' && latestSlackReply?.text) {
        finish({
          source: 'slack-fallback',
          content: latestSlackReply.text,
          replyTs: latestSlackReply.ts,
          warning: 'Local handoff file was not created before timeout; returned latest Slack thread reply instead.',
        });
        return;
      }
      fail(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for OpenAI Dot response.`));
    }, timeoutMs);
  });
}
