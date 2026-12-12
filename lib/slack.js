/**
 * Minimal zero-dependency Slack Web API client built on Node 22 fetch.
 */

const SLACK_API_BASE = 'https://slack.com/api';

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function slackApiCall(method, { token, body, query, signal, fetchImpl = fetch, maxRetries = 2 } = {}) {
  if (!token) {
    throw new Error('Slack token is missing. Configure SLACK_USER_TOKEN in DSH credentials or environment variables.');
  }

  let url = `${SLACK_API_BASE}/${method}`;
  if (query && typeof query === 'object') {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
    }
    const qs = params.toString();
    if (qs) url += `?${qs}`;
  }

  const isPost = body !== undefined;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetchImpl(url, {
      method: isPost ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(isPost ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      },
      body: isPost ? JSON.stringify(body) : undefined,
      signal,
    });

    if (res.status === 429 && attempt < maxRetries) {
      const retryAfterSec = Number(res.headers.get('retry-after')) || 2;
      await sleep(Math.min(retryAfterSec, 15) * 1000, signal);
      continue;
    }

    if (!res.ok) {
      throw new Error(`Slack API ${method} HTTP ${res.status} ${res.statusText}`);
    }

    const data = await res.json();
    if (!data?.ok) {
      const errCode = data?.error || 'unknown_error';
      const detail = data?.response_metadata?.messages?.join('; ');
      throw new Error(`Slack API ${method} failed: ${errCode}${detail ? ` (${detail})` : ''}`);
    }
    return data;
  }

  throw new Error(`Slack API ${method} exceeded rate-limit retries`);
}

export async function authTest({ token, signal, fetchImpl } = {}) {
  const data = await slackApiCall('auth.test', { token, signal, fetchImpl });
  return {
    ok: true,
    team: data.team ?? '',
    teamId: data.team_id ?? '',
    user: data.user ?? '',
    userId: data.user_id ?? '',
    url: data.url ?? '',
  };
}

export async function postMessage({ token, channel, text, threadTs, signal, fetchImpl } = {}) {
  if (!channel) {
    throw new Error('Slack channelId is required. Configure channelId in plugin settings or pass channel_id.');
  }
  const body = {
    channel,
    text,
    ...(threadTs ? { thread_ts: threadTs } : {}),
  };
  const data = await slackApiCall('chat.postMessage', { token, body, signal, fetchImpl });
  return {
    channel: data.channel ?? channel,
    ts: data.ts,
    threadTs: threadTs || data.ts,
  };
}

export async function getThreadReplies({ token, channel, ts, oldest, limit = 50, signal, fetchImpl } = {}) {
  const data = await slackApiCall('conversations.replies', {
    token,
    query: {
      channel,
      ts,
      oldest,
      limit,
    },
    signal,
    fetchImpl,
  });
  return Array.isArray(data.messages) ? data.messages : [];
}
