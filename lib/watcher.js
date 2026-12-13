/**
 * Low-latency result watcher for local handoff files, IMAP email replies, and Slack thread replies.
 * Implements P0 guarantees:
 * - Strict .done marker verification & regular-file checks (no premature half-file completion)
 * - Trusted terminal state (timeouts/partials/unverified Slack acks never return status: 'completed')
 * - Cleanup only deletes verified completed local files (never deletes on failure/timeout/abort)
 * - Read-only IMAP polling (EXAMINE + BODY.PEEK[]) for desktop-free cloud delivery & offline fallback
 * - Slack identity + timestamp lower-bound + optional taskId/final marker verification
 */

import { watch } from 'node:fs';
import { lstat, mkdir, readFile, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { getThreadReplies } from './slack.js';
import { fetchMatchingDotReply } from './imap.js';

const MAX_RESULT_BYTES = 10 * 1024 * 1024; // 10 MiB safety cap

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error(typeof signal?.reason === 'string' ? signal.reason : 'Dot delegation aborted');
  err.name = 'AbortError';
  return err;
}

function parseTs(ts) {
  const n = Number(ts);
  return Number.isFinite(n) ? n : 0;
}

async function readRegularFileSafe(filePath, attempts = 4, delayMs = 80) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const st = await lstat(filePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Refusing non-regular handoff file: ${filePath}`);
      }
      if (st.size > MAX_RESULT_BYTES) {
        throw new Error(`Handoff file exceeds ${MAX_RESULT_BYTES} bytes limit`);
      }
      const text = await readFile(filePath, 'utf8');
      if (text.trim().length > 0) return text;
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, delayMs));
  }
  if (lastErr) throw lastErr;
  return '';
}

async function verifyDoneMarker(donePath, taskId, strictDoneMarker = true) {
  const st = await lstat(donePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing non-regular done marker: ${donePath}`);
  }
  if (st.size > 65536) {
    return { valid: false, reason: 'done marker unexpectedly large' };
  }
  if (st.size === 0) {
    return strictDoneMarker && taskId
      ? { valid: false, reason: 'empty done marker rejected under strictDoneMarker' }
      : { valid: true, weak: true };
  }
  const raw = (await readFile(donePath, 'utf8')).trim();
  if (!taskId) return { valid: true, weak: false };
  if (raw.includes(taskId)) {
    return { valid: true, weak: false };
  }
  if (raw === 'DONE') {
    return strictDoneMarker
      ? { valid: false, reason: 'bare DONE marker without taskId rejected under strictDoneMarker' }
      : { valid: true, weak: true };
  }
  // If another task_id is written into the marker, reject it.
  if (/dot-\d{14}-[a-f0-9]{6}/i.test(raw)) {
    return { valid: false, reason: 'done marker taskId mismatch' };
  }
  return strictDoneMarker
    ? { valid: false, reason: 'done marker missing taskId under strictDoneMarker' }
    : { valid: true, weak: true };
}

const ACK_ONLY_PATTERN = /^(收到|好的|明白|已开始|正在|原生子代理已成功启动|启动中|ok|got it|working on it|started)[。！!.,\s]/i;

function isLikelyAckOnly(text) {
  const t = text.trim();
  return t.length < 180 && ACK_ONLY_PATTERN.test(t);
}

export function pickLatestReply(messages, { rootTs, afterTs, senderUserId, dotUserId, dotBotId } = {}) {
  const lowerBound = Math.max(parseTs(rootTs), parseTs(afterTs));
  const candidates = messages.filter(m => {
    if (!m || typeof m.text !== 'string' || !m.text.trim()) return false;
    if (rootTs && m.ts === rootTs) return false;
    if (lowerBound > 0 && parseTs(m.ts) <= lowerBound) return false;

    // If explicit Dot identity is configured, enforce it strictly.
    if (dotUserId || dotBotId) {
      const userMatch = dotUserId && m.user === dotUserId;
      const botMatch = dotBotId && m.bot_id === dotBotId;
      if (!userMatch && !botMatch) return false;
      return true;
    }

    // Otherwise exclude the sender's own human messages.
    if (senderUserId && m.user === senderUserId && !m.bot_id && m.subtype !== 'bot_message') {
      return false;
    }
    return true;
  });
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => parseTs(a.ts) - parseTs(b.ts));
  return candidates[candidates.length - 1];
}

/**
 * Wait for Dot's output via local handoff file, IMAP email reply, and/or Slack thread reply.
 */
export async function waitForDotResult({
  resultPath,
  donePath,
  taskId,
  delivery = 'file',
  mode = 'subagent',
  strictDoneMarker = true,
  email,
  slack,
  timeoutMs = 600_000,
  pollIntervalMs = 500,
  fileSettleMs = 3000,
  emailPollIntervalMs = 8000,
  slackPollIntervalMs = 3000,
  slackSettleMs = 4500,
  cleanup = false,
  signal,
}) {
  if (signal?.aborted) throw makeAbortError(signal);

  const effectiveDelivery = delivery === 'auto'
    ? (email && !resultPath ? 'email' : (mode === 'direct' ? 'slack' : (email ? 'file-with-email-fallback' : 'file-with-slack-diagnostic')))
    : (delivery === 'file' && email ? 'file-with-email-fallback' : delivery);

  const useFile = effectiveDelivery === 'file'
    || effectiveDelivery === 'file-with-email-fallback'
    || effectiveDelivery === 'file-with-slack-diagnostic';
  const useEmail = (effectiveDelivery === 'email' || effectiveDelivery === 'file-with-email-fallback')
    && Boolean(email?.host && email?.user && email?.pass && email?.fromEmail);
  const useSlack = (effectiveDelivery === 'slack' || effectiveDelivery === 'file-with-slack-diagnostic')
    && Boolean(slack?.token && slack?.channel && slack?.threadTs);

  if (useFile && resultPath) {
    await mkdir(dirname(resultPath), { recursive: true });
  }
  if (signal?.aborted) throw makeAbortError(signal);

  const startedAt = Date.now();
  const fetchEmailReplyImpl = email?.fetchReplyImpl ?? fetchMatchingDotReply;

  return new Promise((resolve, reject) => {
    let settled = false;
    let fsWatcher = null;
    let filePollTimer = null;
    let emailPollTimer = null;
    let slackPollTimer = null;
    let timeoutTimer = null;
    let checkingFile = false;
    let checkingEmail = false;
    let checkingSlack = false;
    const internalAc = new AbortController();

    // File settle tracking (only used when strictDoneMarker === false)
    let lastFileSig = null;
    let lastFileChangeAt = 0;

    // Slack reply tracking
    let latestSlackReply = null;
    let latestSlackSig = null;
    let latestSlackChangeAt = 0;

    const releaseWatchers = () => {
      internalAc.abort();
      if (fsWatcher) {
        try { fsWatcher.close(); } catch { /* ignore */ }
        fsWatcher = null;
      }
      if (filePollTimer) { clearInterval(filePollTimer); filePollTimer = null; }
      if (emailPollTimer) { clearInterval(emailPollTimer); emailPollTimer = null; }
      if (slackPollTimer) { clearInterval(slackPollTimer); slackPollTimer = null; }
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      signal?.removeEventListener('abort', onAbort);
    };

    const maybeCleanupVerifiedFiles = async (outcome) => {
      // P1-4 fix: NEVER delete handoff files on failure, timeout, abort, or partial.
      if (!cleanup || !useFile || outcome.status !== 'completed' || outcome.source !== 'file') {
        return;
      }
      await Promise.allSettled([
        resultPath ? unlink(resultPath) : Promise.resolve(),
        donePath ? unlink(donePath) : Promise.resolve(),
      ]);
    };

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      releaseWatchers();
      void maybeCleanupVerifiedFiles(outcome).finally(() => resolve({
        ...outcome,
        elapsedMs: Date.now() - startedAt,
      }));
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      releaseWatchers();
      reject(err);
    };

    const onAbort = () => fail(makeAbortError(signal));
    signal?.addEventListener('abort', onAbort, { once: true });

    const checkFile = async () => {
      if (settled || checkingFile || !useFile || !resultPath) return;
      checkingFile = true;
      try {
        // 1. Primary path: verified completion marker
        if (donePath) {
          try {
            const marker = await verifyDoneMarker(donePath, taskId, strictDoneMarker);
            if (marker.valid) {
              const content = await readRegularFileSafe(resultPath);
              if (content.trim().length > 0) {
                finish({
                  status: 'completed',
                  source: 'file',
                  content,
                  resultPath,
                  ...(marker.weak ? { warning: 'Done marker verified with legacy/empty content.' } : {}),
                });
                return;
              }
            }
          } catch { /* donePath not yet created */ }
        }

        // 2. Legacy settle fallback ONLY when strictDoneMarker is explicitly disabled
        if (!strictDoneMarker) {
          try {
            const st = await lstat(resultPath);
            if (!st.isSymbolicLink() && st.isFile() && st.size > 0) {
              const sig = `${st.size}:${st.mtimeMs}`;
              const now = Date.now();
              if (sig !== lastFileSig) {
                lastFileSig = sig;
                lastFileChangeAt = now;
              } else if (now - lastFileChangeAt >= fileSettleMs) {
                const content = await readRegularFileSafe(resultPath, 2, 50);
                if (content.trim().length > 0) {
                  finish({
                    status: 'completed',
                    source: 'file-settled',
                    content,
                    resultPath,
                    warning: 'Completed via settle heuristic without .done marker (strictDoneMarker=false).',
                  });
                  return;
                }
              }
            }
          } catch { /* resultPath not yet created */ }
        }
      } finally {
        checkingFile = false;
      }
    };

    const checkEmail = async () => {
      if (settled || checkingEmail || !useEmail) return;
      checkingEmail = true;
      try {
        const reply = await fetchEmailReplyImpl({
          host: email.host,
          port: email.port,
          secure: email.secure,
          proxy: email.proxy,
          user: email.user,
          pass: email.pass,
          mailbox: email.mailbox,
          fromEmail: email.fromEmail,
          messageId: email.messageId,
          taskId,
          nonce: email.nonce,
          sinceUid: email.sinceUid,
          signal: internalAc.signal,
        });
        if (reply && reply.content && reply.content.trim().length > 0) {
          if (isLikelyAckOnly(reply.content) && !reply.verifiedEnvelope) {
            return;
          }
          const isFallback = effectiveDelivery === 'file-with-email-fallback';
          finish({
            status: 'completed',
            source: isFallback ? 'email-fallback' : 'email',
            content: reply.content,
            verifiedEnvelope: Boolean(reply.verifiedEnvelope),
            replyMessageId: reply.messageId || '',
            ...(isFallback ? { warning: 'Returned via Dot Email IMAP fallback (local handoff file was not written).' } : {}),
          });
        }
      } catch {
        // Non-fatal; retry on next poll interval.
      } finally {
        checkingEmail = false;
      }
    };

    const checkSlack = async () => {
      if (settled || checkingSlack || !useSlack) return;
      checkingSlack = true;
      try {
        const messages = await getThreadReplies({
          token: slack.token,
          channel: slack.channel,
          ts: slack.threadTs,
          oldest: slack.afterTs,
          signal: internalAc.signal,
          fetchImpl: slack.fetchImpl,
        });
        const reply = pickLatestReply(messages, {
          rootTs: slack.threadTs,
          afterTs: slack.afterTs,
          senderUserId: slack.senderUserId,
          dotUserId: slack.dotUserId,
          dotBotId: slack.dotBotId,
        });
        if (reply) {
          const sig = `${reply.ts}:${reply.text}`;
          const now = Date.now();
          latestSlackReply = reply;
          const hasExplicitFinal = taskId && reply.text.includes(`[dsh-dot-bridge final task_id=${taskId}]`);
          if (effectiveDelivery === 'slack') {
            if (hasExplicitFinal) {
              finish({ status: 'completed', source: 'slack', content: reply.text, replyTs: reply.ts });
              return;
            }
            if (sig !== latestSlackSig) {
              latestSlackSig = sig;
              latestSlackChangeAt = now;
            } else if (!isLikelyAckOnly(reply.text) && now - latestSlackChangeAt >= slackSettleMs) {
              finish({
                status: 'completed',
                source: 'slack',
                content: reply.text,
                replyTs: reply.ts,
              });
            }
          }
        }
      } catch {
        // Non-fatal while waiting for file or next poll.
      } finally {
        checkingSlack = false;
      }
    };

    if (useFile && resultPath) {
      try {
        fsWatcher = watch(dirname(resultPath), { persistent: false }, () => {
          void checkFile();
        });
        fsWatcher.on('error', () => { /* polling continues */ });
      } catch {
        // Fallback to polling only.
      }
      filePollTimer = setInterval(() => { void checkFile(); }, pollIntervalMs);
      void checkFile();
    }

    if (useEmail) {
      const interval = Math.max(100, Number(email.pollIntervalMs || emailPollIntervalMs) || 8000);
      emailPollTimer = setInterval(() => { void checkEmail(); }, interval);
      // Give SMTP delivery a short head start before the first IMAP poll
      setTimeout(() => { void checkEmail(); }, Math.min(interval, 2000));
    }

    if (useSlack) {
      slackPollTimer = setInterval(() => { void checkSlack(); }, slackPollIntervalMs);
      if (effectiveDelivery === 'slack') { void checkSlack(); }
    }

    timeoutTimer = setTimeout(async () => {
      if (settled) return;
      // Check if an unmarked partial result file exists
      if (useFile && resultPath) {
        try {
          const partial = await readRegularFileSafe(resultPath, 1, 20);
          if (partial.trim().length > 0) {
            finish({
              status: 'partial',
              source: 'file-partial',
              content: partial,
              resultPath,
              warning: 'Timed out before .done marker appeared; returning unverified partial file content.',
            });
            return;
          }
        } catch { /* no partial file */ }
      }

      // In file-with-slack-diagnostic mode, NEVER mark a cached Slack ack/error as completed.
      if (effectiveDelivery === 'file-with-slack-diagnostic' && latestSlackReply?.text) {
        finish({
          status: 'timed_out',
          source: 'slack-diagnostic',
          content: latestSlackReply.text,
          replyTs: latestSlackReply.ts,
          warning: 'Timed out waiting for verified local handoff file; returning latest Slack thread message for diagnostics only.',
        });
        return;
      }
      fail(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for OpenAI Dot response.`));
    }, timeoutMs);
  });
}
