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

export async function slackApiCall(method, { token, body, query, signal, fetchImpl = fetch, maxRetries = 2, maxRetryAfterSec = 60 } = {}) {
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

    if (res.status === 429) {
      const retryAfterSec = Number(res.headers.get('retry-after')) || 2;
      if (attempt < maxRetries && retryAfterSec <= maxRetryAfterSec) {
        await sleep(retryAfterSec * 1000, signal);
        continue;
      }
      throw new Error(`Slack API ${method} rate limited (Retry-After=${retryAfterSec}s)`);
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
    throw new Error('Slack channelId is required. Configure channelId in plugin settings.');
  }
  const body = {
    channel,
    text,
    unfurl_links: false,
    unfurl_media: false,
    ...(threadTs ? { thread_ts: threadTs } : {}),
  };
  const data = await slackApiCall('chat.postMessage', { token, body, signal, fetchImpl });
  if (!data.ts || typeof data.ts !== 'string') {
    throw new Error('Slack API chat.postMessage succeeded without returning a valid message ts');
  }
  return {
    channel: data.channel ?? channel,
    ts: data.ts,
    threadTs: threadTs || data.ts,
  };
}

export async function getChannelHistory({ token, channel, oldest, limit = 20, signal, fetchImpl } = {}) {
  const data = await slackApiCall('conversations.history', {
    token,
    query: {
      channel,
      oldest,
      limit,
    },
    signal,
    fetchImpl,
  });
  return Array.isArray(data.messages) ? data.messages : [];
}

export async function getThreadReplies({ token, channel, ts, oldest, limit = 50, maxPages = 3, signal, fetchImpl } = {}) {
  const all = [];
  let cursor = '';
  for (let page = 0; page < maxPages; page++) {
    const data = await slackApiCall('conversations.replies', {
      token,
      query: {
        channel,
        ts,
        oldest,
        limit,
        ...(cursor ? { cursor } : {}),
      },
      signal,
      fetchImpl,
    });
    if (Array.isArray(data.messages)) {
      all.push(...data.messages);
    }
    cursor = data.response_metadata?.next_cursor || '';
    if (!cursor) break;
  }
  return all;
}
