/**
 * Zero-dependency SMTP client (TLS / STARTTLS) for sending tasks to OpenAI Dot Email.
 * Uses Node 22 built-in node:net and node:tls.
 */

import net from 'node:net';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';

function sanitizeHeader(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function encodeMimeHeader(text) {
  const clean = sanitizeHeader(text);
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function dotStuff(body) {
  return String(body ?? '')
    .replace(/\r?\n/g, '\r\n')
    .replace(/^\./gm, '..');
}

export function buildMimeMessage({
  from,
  to,
  subject,
  text,
  messageId,
  inReplyTo,
  references,
}) {
  const domain = (from.split('@')[1] || 'localhost').replace(/[^A-Za-z0-9.-]/g, '');
  const msgId = messageId || `<${Date.now()}.${randomBytes(6).toString('hex')}@${domain}>`;
  const bodyBase64 = Buffer.from(String(text ?? ''), 'utf8')
    .toString('base64')
    .replace(/.{1,76}/g, '$&\r\n')
    .trimEnd();

  const headers = [
    `From: ${sanitizeHeader(from)}`,
    `To: ${sanitizeHeader(to)}`,
    `Subject: ${encodeMimeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${sanitizeHeader(msgId)}`,
    ...(inReplyTo ? [`In-Reply-To: ${sanitizeHeader(inReplyTo)}`] : []),
    ...(references ? [`References: ${sanitizeHeader(references)}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];

  return {
    messageId: msgId,
    raw: `${headers.join('\r\n')}\r\n\r\n${dotStuff(bodyBase64)}\r\n`,
  };
}

function createResponseReader(socket, signal) {
  let buffer = '';
  const queue = [];
  let closedErr = null;

  const flushWaiters = () => {
    while (queue.length > 0) {
      const lines = [];
      let consumed = 0;
      let done = false;
      let code = 0;
      const regex = /^(\d{3})([ -])(.*)$/;

      let idx = 0;
      while (idx < buffer.length) {
        const nl = buffer.indexOf('\n', idx);
        if (nl === -1) break;
        const line = buffer.slice(idx, nl).replace(/\r$/, '');
        idx = nl + 1;
        lines.push(line);
        const m = regex.exec(line);
        if (m) {
          code = Number(m[1]);
          if (m[2] === ' ') {
            consumed = idx;
            done = true;
            break;
          }
        }
      }

      if (done) {
        buffer = buffer.slice(consumed);
        const waiter = queue.shift();
        waiter.resolve({ code, text: lines.join('\n') });
      } else if (closedErr) {
        const waiter = queue.shift();
        waiter.reject(closedErr);
      } else {
        break;
      }
    }
  };

  const onData = (chunk) => {
    buffer += chunk.toString('utf8');
    flushWaiters();
  };
  const onError = (err) => {
    closedErr = err;
    flushWaiters();
  };
  const onClose = () => {
    if (!closedErr) closedErr = new Error('SMTP connection closed unexpectedly');
    flushWaiters();
  };
  const onAbort = () => {
    closedErr = signal.reason instanceof Error ? signal.reason : new Error('SMTP operation aborted');
    socket.destroy();
    flushWaiters();
  };

  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);
  signal?.addEventListener('abort', onAbort, { once: true });

  return {
    readResponse(timeoutMs = 15000) {
      if (closedErr && !buffer) return Promise.reject(closedErr);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const pos = queue.indexOf(entry);
          if (pos !== -1) queue.splice(pos, 1);
          reject(new Error(`SMTP response timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        const entry = {
          resolve: (val) => { clearTimeout(timer); resolve(val); },
          reject: (err) => { clearTimeout(timer); reject(err); },
        };
        queue.push(entry);
        flushWaiters();
      });
    },
    detach() {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

async function sendCommand(socket, reader, cmd, expectedCodes, timeoutMs = 15000) {
  if (cmd !== null) {
    socket.write(`${cmd}\r\n`);
  }
  const res = await reader.readResponse(timeoutMs);
  if (!expectedCodes.includes(res.code)) {
    throw new Error(`SMTP error (${res.code}): ${res.text}`);
  }
  return res;
}

export function parseHttpProxy(rawProxy) {
  const text = String(rawProxy ?? '').trim();
  if (!text) return null;
  const normalized = /^https?:\/\//i.test(text) ? text : `http://${text}`;
  const u = new URL(normalized);
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  const auth = (u.username || u.password)
    ? Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`, 'utf8').toString('base64')
    : '';
  return { host: u.hostname, port, auth };
}

export function connectViaHttpProxy({ proxyHost, proxyPort, proxyAuth, targetHost, targetPort, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: proxyHost, port: proxyPort });
    let settled = false;
    let buf = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      s.destroy();
      reject(new Error(`SMTP proxy CONNECT timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      s.destroy();
      reject(err);
    };

    const onData = (chunk) => {
      buf += chunk.toString('latin1');
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (buf.length > 16384) fail(new Error('SMTP proxy response header too large'));
        return;
      }
      s.off('data', onData);
      s.off('error', fail);
      s.off('close', onClose);
      clearTimeout(timer);
      const statusLine = buf.slice(0, buf.indexOf('\r\n'));
      if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
        settled = true;
        s.destroy();
        reject(new Error(`SMTP proxy CONNECT failed: ${statusLine}`));
        return;
      }
      const leftover = buf.slice(headerEnd + 4);
      if (leftover.length > 0) {
        s.unshift(Buffer.from(leftover, 'latin1'));
      }
      settled = true;
      resolve(s);
    };

    const onClose = () => fail(new Error('SMTP proxy closed connection before CONNECT completed'));

    s.on('error', fail);
    s.on('close', onClose);
    s.on('data', onData);
    s.once('connect', () => {
      const lines = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
        ...(proxyAuth ? [`Proxy-Authorization: Basic ${proxyAuth}`] : []),
        'Proxy-Connection: keep-alive',
        '',
        '',
      ];
      s.write(lines.join('\r\n'));
    });
  });
}

/**
 * Send a plain-text UTF-8 email via SMTP (implicit TLS on 465 or STARTTLS on 587).
 * Supports optional HTTP CONNECT proxy (e.g. http://127.0.0.1:7890).
 */
export async function sendDotEmail({
  host,
  port = 465,
  secure,
  proxy,
  user,
  pass,
  from,
  to,
  subject,
  text,
  messageId,
  inReplyTo,
  references,
  timeoutMs = 20000,
  signal,
} = {}) {
  if (!host) throw new Error('Missing SMTP host (smtpHost).');
  if (!user || !pass) throw new Error('Missing SMTP credentials (smtpUser / DOT_SMTP_PASS).');
  if (!to) throw new Error('Missing target Dot email address (dotEmail).');

  const sender = sanitizeHeader(from || user);
  const recipient = sanitizeHeader(to);
  const numericPort = Number(port) || 465;
  const useImplicitTls = typeof secure === 'boolean' ? secure : numericPort === 465;
  const parsedProxy = parseHttpProxy(proxy);

  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('SMTP send aborted');
  }

  const mime = buildMimeMessage({
    from: sender,
    to: recipient,
    subject,
    text,
    messageId,
    inReplyTo,
    references,
  });

  let socket;
  if (parsedProxy) {
    const tunnel = await connectViaHttpProxy({
      proxyHost: parsedProxy.host,
      proxyPort: parsedProxy.port,
      proxyAuth: parsedProxy.auth,
      targetHost: host,
      targetPort: numericPort,
      timeoutMs,
    });
    socket = useImplicitTls
      ? await new Promise((resolve, reject) => {
        const onErr = (err) => reject(err);
        const t = tls.connect({ socket: tunnel, servername: host, timeout: timeoutMs }, () => {
          t.off('error', onErr);
          resolve(t);
        });
        t.once('error', onErr);
      })
      : tunnel;
  } else {
    socket = await new Promise((resolve, reject) => {
      const onErr = (err) => reject(err);
      const s = useImplicitTls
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

  let reader = createResponseReader(socket, signal);
  try {
    await sendCommand(socket, reader, null, [220], timeoutMs);
    const ehloHost = 'dsh-dot-bridge.local';
    let ehloRes = await sendCommand(socket, reader, `EHLO ${ehloHost}`, [250], timeoutMs);

    if (!useImplicitTls) {
      if (!/STARTTLS/i.test(ehloRes.text)) {
        throw new Error('SMTP server does not advertise STARTTLS; refusing plaintext auth.');
      }
      await sendCommand(socket, reader, 'STARTTLS', [220], timeoutMs);
      reader.detach();
      socket = await new Promise((resolve, reject) => {
        const upgraded = tls.connect({ socket, servername: host }, () => resolve(upgraded));
        upgraded.once('error', reject);
      });
      reader = createResponseReader(socket, signal);
      ehloRes = await sendCommand(socket, reader, `EHLO ${ehloHost}`, [250], timeoutMs);
    }

    if (/AUTH[^\n]*PLAIN/i.test(ehloRes.text)) {
      const authBlob = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
      await sendCommand(socket, reader, `AUTH PLAIN ${authBlob}`, [235], timeoutMs);
    } else {
      await sendCommand(socket, reader, 'AUTH LOGIN', [334], timeoutMs);
      await sendCommand(socket, reader, Buffer.from(user, 'utf8').toString('base64'), [334], timeoutMs);
      await sendCommand(socket, reader, Buffer.from(pass, 'utf8').toString('base64'), [235], timeoutMs);
    }

    await sendCommand(socket, reader, `MAIL FROM:<${sender}>`, [250], timeoutMs);
    await sendCommand(socket, reader, `RCPT TO:<${recipient}>`, [250, 251], timeoutMs);
    await sendCommand(socket, reader, 'DATA', [354], timeoutMs);
    await sendCommand(socket, reader, `${mime.raw}.`, [250], timeoutMs);
    try {
      await sendCommand(socket, reader, 'QUIT', [221], 5000);
    } catch {
      // Ignore QUIT errors after DATA 250 OK.
    }

    return {
      ok: true,
      messageId: mime.messageId,
      from: sender,
      to: recipient,
      host,
      port: numericPort,
      secure: useImplicitTls,
    };
  } finally {
    reader.detach();
    socket.destroy();
  }
}
