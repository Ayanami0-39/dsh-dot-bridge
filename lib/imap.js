/**
 * Zero-dependency read-only IMAP client (TLS / HTTP CONNECT proxy) for reading
 * OpenAI Dot replies from the owner's mailbox without requiring ChatGPT Desktop.
 * Uses EXAMINE + BODY.PEEK[] so mailbox unread state is never modified.
 */

import net from 'node:net';
import tls from 'node:tls';
import { parseHttpProxy, connectViaHttpProxy } from './email.js';

const WELL_KNOWN_IMAP_HOSTS = Object.freeze({
  'smtp.gmail.com': 'imap.gmail.com',
  'smtp.qq.com': 'imap.qq.com',
  'smtp.exmail.qq.com': 'imap.exmail.qq.com',
  'smtp.office365.com': 'outlook.office365.com',
  'smtp-mail.outlook.com': 'outlook.office365.com',
  'smtp.163.com': 'imap.163.com',
  'smtp.126.com': 'imap.126.com',
  'smtp.mail.me.com': 'imap.mail.me.com',
  'smtp.fastmail.com': 'imap.fastmail.com',
  'smtp.zoho.com': 'imap.zoho.com',
});

export function deriveImapHost(smtpHost) {
  const clean = String(smtpHost ?? '').trim().toLowerCase();
  if (!clean) return '';
  if (Object.hasOwn(WELL_KNOWN_IMAP_HOSTS, clean)) {
    return WELL_KNOWN_IMAP_HOSTS[clean];
  }
  if (clean.startsWith('smtp.')) {
    return `imap.${clean.slice(5)}`;
  }
  return clean;
}

function quoteImap(value) {
  return `"${String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

async function openImapSocket({ host, port = 993, secure = true, proxy, timeoutMs = 15000 }) {
  const numericPort = Number(port) || 993;
  const parsedProxy = parseHttpProxy(proxy);
  if (parsedProxy) {
    const tunnel = await connectViaHttpProxy({
      proxyHost: parsedProxy.host,
      proxyPort: parsedProxy.port,
      proxyAuth: parsedProxy.auth,
      targetHost: host,
      targetPort: numericPort,
      timeoutMs,
    });
    if (!secure) return tunnel;
    return new Promise((resolve, reject) => {
      const onErr = (err) => reject(err);
      const t = tls.connect({ socket: tunnel, servername: host, timeout: timeoutMs }, () => {
        t.off('error', onErr);
        resolve(t);
      });
      t.once('error', onErr);
    });
  }
  return new Promise((resolve, reject) => {
    const onErr = (err) => reject(err);
    const s = secure
      ? tls.connect({ host, port: numericPort, servername: host, timeout: timeoutMs }, () => {
        s.off('error', onErr);
        resolve(s);
      })
      : net.connect({ host, port: numericPort, timeout: timeoutMs }, () => {
        s.off('error', onErr);
        resolve(s);
      });
    s.once('error', onErr);
  });
}

/**
 * Byte-accurate IMAP response reader supporting {NNN}\r\n literals.
 */
function createImapSession(socket, signal) {
  let rawBuf = Buffer.alloc(0);
  let closedErr = null;
  let tagSeq = 0;
  const waiters = [];

  const parseUntilTag = (tag) => {
    let pos = 0;
    const lines = [];
    const literals = [];
    while (pos < rawBuf.length) {
      const crlf = rawBuf.indexOf('\r\n', pos);
      if (crlf === -1) return null;
      const line = rawBuf.slice(pos, crlf).toString('latin1');
      let nextPos = crlf + 2;

      const litMatch = /\{(\d+)\}$/.exec(line);
      if (litMatch) {
        const litLen = Number(litMatch[1]);
        if (rawBuf.length < nextPos + litLen) return null;
        const litBuf = rawBuf.slice(nextPos, nextPos + litLen);
        literals.push({ headerLine: line, data: litBuf });
        lines.push(line);
        pos = nextPos + litLen;
        continue;
      }

      lines.push(line);
      pos = nextPos;

      if (tag === null) {
        // Greeting line
        if (/^\*\s+(OK|PREAUTH|BYE)\b/i.test(line)) {
          rawBuf = rawBuf.slice(pos);
          return { status: line, lines, literals };
        }
      } else if (line.startsWith(`${tag} `)) {
        rawBuf = rawBuf.slice(pos);
        return { status: line.slice(tag.length + 1), lines, literals };
      }
    }
    return null;
  };

  const flush = () => {
    while (waiters.length > 0) {
      const w = waiters[0];
      const parsed = parseUntilTag(w.tag);
      if (parsed) {
        waiters.shift();
        w.resolve(parsed);
      } else if (closedErr) {
        waiters.shift();
        w.reject(closedErr);
      } else {
        break;
      }
    }
  };

  const onData = (chunk) => {
    rawBuf = rawBuf.length ? Buffer.concat([rawBuf, chunk]) : Buffer.from(chunk);
    flush();
  };
  const onError = (err) => {
    closedErr = err;
    flush();
  };
  const onClose = () => {
    if (!closedErr) closedErr = new Error('IMAP connection closed unexpectedly');
    flush();
  };
  const onAbort = () => {
    closedErr = signal.reason instanceof Error ? signal.reason : new Error('IMAP operation aborted');
    socket.destroy();
    flush();
  };

  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);
  signal?.addEventListener('abort', onAbort, { once: true });

  const waitTag = (tag, timeoutMs = 15000) => {
    if (closedErr && rawBuf.length === 0) return Promise.reject(closedErr);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`IMAP command timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const entry = {
        tag,
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      };
      waiters.push(entry);
      flush();
    });
  };

  return {
    readGreeting(timeoutMs = 15000) {
      return waitTag(null, timeoutMs);
    },
    async command(cmd, timeoutMs = 15000) {
      tagSeq += 1;
      const tag = `A${String(tagSeq).padStart(4, '0')}`;
      socket.write(`${tag} ${cmd}\r\n`);
      const res = await waitTag(tag, timeoutMs);
      if (!/^OK\b/i.test(res.status)) {
        throw new Error(`IMAP error (${cmd.split(' ')[0]}): ${res.status}`);
      }
      return res;
    },
    close() {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
    },
  };
}

export function parseMailHeaders(rawHeaderText) {
  const unfolded = String(rawHeaderText ?? '').replace(/\r?\n[ \t]+/g, ' ');
  const map = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (map[key]) map[key] += ` ${val}`;
    else map[key] = val;
  }
  return map;
}

function decodeQuotedPrintable(input) {
  const softJoined = String(input ?? '').replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < softJoined.length; i += 1) {
    if (softJoined[i] === '=' && /^[0-9a-fA-F]{2}$/.test(softJoined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(softJoined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(softJoined.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function decodePartContent(body, transferEncoding = '') {
  const enc = String(transferEncoding ?? '').trim().toLowerCase();
  if (enc === 'base64') {
    const cleaned = String(body ?? '').replace(/[^A-Za-z0-9+/=]/g, '');
    return Buffer.from(cleaned, 'base64').toString('utf8');
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintable(body);
  }
  return String(body ?? '');
}

function stripHtml(html) {
  return String(html ?? '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .trim();
}

/**
 * Strip trailing Dot signature & quoted original message from a reply.
 */
export function stripQuotedReply(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (/^Sent by a dot, a personal assistant in ChatGPT\.?$/i.test(trimmed)) {
      if (kept.length > 0 && kept[kept.length - 1].trim() === '---') {
        kept.pop();
      }
      break;
    }
    if (/^On .+ wrote:$/i.test(trimmed)) {
      break;
    }
    if (/^>/.test(trimmed) && kept.length > 0) {
      break;
    }
    kept.push(line);
  }
  return kept.join('\n').trim();
}

/**
 * Extract DSH-BEGIN ... DSH-END envelope if present, validating taskId and nonce.
 */
export function extractDshEnvelope(text, { taskId, nonce } = {}) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  const beginRe = /^DSH-BEGIN\b([^\n]*)$/m;
  const beginMatch = beginRe.exec(normalized);
  if (!beginMatch) return { found: false, content: normalized.trim() };

  const meta = beginMatch[1] || '';
  const afterBegin = normalized.slice(beginMatch.index + beginMatch[0].length).replace(/^\n/, '');
  const endRe = /^DSH-END\b([^\n]*)$/m;
  const endMatch = endRe.exec(afterBegin);
  if (!endMatch) return { found: false, content: normalized.trim() };

  const endMeta = endMatch[1] || '';
  if (taskId && (!meta.includes(taskId) || !endMeta.includes(taskId))) {
    return { found: false, mismatch: 'taskId', content: normalized.trim() };
  }
  if (nonce && (!meta.includes(nonce) || !endMeta.includes(nonce))) {
    return { found: false, mismatch: 'nonce', content: normalized.trim() };
  }

  const inner = afterBegin.slice(0, endMatch.index).trim();
  return { found: true, verified: true, content: inner };
}

/**
 * Decode raw IMAP BODY[TEXT] (handles single-part and multipart MIME).
 */
export function decodeMimeBody(rawBody, topHeaders = {}) {
  const text = String(rawBody ?? '');
  const topCt = String(topHeaders['content-type'] ?? '');
  const topEnc = String(topHeaders['content-transfer-encoding'] ?? '');

  let boundary = '';
  const bMatch = /boundary="?([^";\r\n]+)"?/i.exec(topCt);
  if (bMatch) {
    boundary = bMatch[1].trim();
  } else {
    const firstLine = /^--([^\r\n-][^\r\n]{4,})\r?\n/.exec(text.trimStart());
    if (firstLine) boundary = firstLine[1].trim();
  }

  if (!boundary) {
    const decoded = decodePartContent(text, topEnc);
    return /text\/html/i.test(topCt) ? stripHtml(decoded) : decoded.trim();
  }

  const parts = text.split(`--${boundary}`);
  let plainText = '';
  let htmlText = '';
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed || trimmed === '--') continue;
    const sep = part.indexOf('\r\n\r\n') !== -1 ? '\r\n\r\n' : '\n\n';
    const idx = part.indexOf(sep);
    if (idx === -1) continue;
    const partHeaders = parseMailHeaders(part.slice(0, idx));
    const partBody = part.slice(idx + sep.length);
    const ct = String(partHeaders['content-type'] ?? 'text/plain').toLowerCase();
    const enc = partHeaders['content-transfer-encoding'] || '';

    if (ct.includes('multipart/')) {
      const nested = decodeMimeBody(partBody, partHeaders);
      if (nested && !plainText) plainText = nested;
    } else if (ct.includes('text/plain') && !plainText) {
      plainText = decodePartContent(partBody, enc).trim();
    } else if (ct.includes('text/html') && !htmlText) {
      htmlText = stripHtml(decodePartContent(partBody, enc));
    }
  }

  return (plainText || htmlText || text).trim();
}

function parseExamineMetadata(lines) {
  let uidNext = 0;
  let uidValidity = 0;
  let exists = 0;
  for (const line of lines) {
    const un = /\[UIDNEXT\s+(\d+)\]/i.exec(line);
    if (un) uidNext = Number(un[1]);
    const uv = /\[UIDVALIDITY\s+(\d+)\]/i.exec(line);
    if (uv) uidValidity = Number(uv[1]);
    const ex = /^\*\s+(\d+)\s+EXISTS\b/i.exec(line);
    if (ex) exists = Number(ex[1]);
  }
  return { uidNext, uidValidity, exists };
}

/**
 * Read-only IMAP mailbox check (EXAMINE INBOX). Returns current UID cursor.
 */
export async function checkImapMailbox({
  host,
  port = 993,
  secure = true,
  proxy,
  user,
  pass,
  mailbox = 'INBOX',
  timeoutMs = 15000,
  signal,
} = {}) {
  if (!host) throw new Error('Missing IMAP host (imapHost / smtpHost).');
  if (!user || !pass) throw new Error('Missing IMAP credentials (smtpUser / DOT_SMTP_PASS).');
  if (signal?.aborted) throw new Error('IMAP check aborted');

  const socket = await openImapSocket({ host, port, secure, proxy, timeoutMs });
  const session = createImapSession(socket, signal);
  try {
    await session.readGreeting(timeoutMs);
    await session.command(`LOGIN ${quoteImap(user)} ${quoteImap(pass)}`, timeoutMs);
    const examineRes = await session.command(`EXAMINE ${quoteImap(mailbox)}`, timeoutMs);
    const meta = parseExamineMetadata(examineRes.lines);
    try { await session.command('LOGOUT', 4000); } catch { /* ignore */ }
    return { ok: true, host, port: Number(port) || 993, mailbox, ...meta };
  } finally {
    session.close();
  }
}

/**
 * Single-shot read-only IMAP poll looking for Dot's reply to a specific task.
 * Uses EXAMINE + BODY.PEEK[] so mailbox flags are untouched.
 */
export async function fetchMatchingDotReply({
  host,
  port = 993,
  secure = true,
  proxy,
  user,
  pass,
  mailbox = 'INBOX',
  fromEmail,
  messageId,
  taskId,
  nonce,
  sinceUid = 1,
  timeoutMs = 15000,
  signal,
} = {}) {
  if (!host || !user || !pass || !fromEmail) return null;
  if (signal?.aborted) throw new Error('IMAP poll aborted');

  const socket = await openImapSocket({ host, port, secure, proxy, timeoutMs });
  const session = createImapSession(socket, signal);
  try {
    await session.readGreeting(timeoutMs);
    await session.command(`LOGIN ${quoteImap(user)} ${quoteImap(pass)}`, timeoutMs);
    await session.command(`EXAMINE ${quoteImap(mailbox)}`, timeoutMs);

    const uidFloor = Math.max(1, Number(sinceUid) || 1);
    const searchRes = await session.command(
      `UID SEARCH UID ${uidFloor}:* FROM ${quoteImap(fromEmail)}`,
      timeoutMs,
    );
    const uids = [];
    for (const line of searchRes.lines) {
      const m = /^\*\s+SEARCH\b(.*)$/i.exec(line);
      if (m) {
        for (const tok of m[1].trim().split(/\s+/)) {
          const n = Number(tok);
          if (Number.isFinite(n) && n >= uidFloor) uids.push(n);
        }
      }
    }
    if (uids.length === 0) {
      try { await session.command('LOGOUT', 3000); } catch { /* ignore */ }
      return null;
    }

    // Inspect newest candidates first (at most 5)
    const candidates = uids.sort((a, b) => b - a).slice(0, 5);
    const cleanMsgId = String(messageId ?? '').trim().toLowerCase();
    const cleanFrom = String(fromEmail).trim().toLowerCase();

    for (const uid of candidates) {
      const fetchRes = await session.command(
        `UID FETCH ${uid} (BODY.PEEK[HEADER.FIELDS (FROM DATE SUBJECT MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] BODY.PEEK[TEXT])`,
        timeoutMs,
      );
      let rawHeader = '';
      let rawBody = '';
      for (const lit of fetchRes.literals) {
        if (/BODY\[HEADER/i.test(lit.headerLine)) {
          rawHeader = lit.data.toString('utf8');
        } else if (/BODY\[TEXT\]/i.test(lit.headerLine)) {
          rawBody = lit.data.toString('utf8');
        }
      }
      const headers = parseMailHeaders(rawHeader);
      const fromHeader = String(headers.from || '').toLowerCase();
      if (!fromHeader.includes(cleanFrom)) continue;

      const inReplyTo = String(headers['in-reply-to'] || '').toLowerCase();
      const references = String(headers.references || '').toLowerCase();
      const subject = String(headers.subject || '');
      const decodedFull = decodeMimeBody(rawBody, headers);
      const cleanReply = stripQuotedReply(decodedFull);

      const threadMatched = Boolean(
        cleanMsgId && (inReplyTo.includes(cleanMsgId) || references.includes(cleanMsgId)),
      );
      const taskMatched = Boolean(
        taskId && (subject.includes(taskId) || cleanReply.includes(taskId)),
      );
      const nonceMatched = Boolean(nonce && cleanReply.includes(nonce));

      if (!threadMatched && !taskMatched && !nonceMatched) continue;

      const envelope = extractDshEnvelope(cleanReply, { taskId, nonce });
      try { await session.command('LOGOUT', 3000); } catch { /* ignore */ }
      return {
        uid,
        messageId: headers['message-id'] || '',
        date: headers.date || '',
        subject,
        verifiedEnvelope: Boolean(envelope.verified),
        threadMatched,
        content: envelope.found ? envelope.content : cleanReply,
      };
    }

    try { await session.command('LOGOUT', 3000); } catch { /* ignore */ }
    return null;
  } finally {
    session.close();
  }
}
