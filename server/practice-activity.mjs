import { createHmac, randomBytes, randomUUID } from 'node:crypto';

const ACTIVE_TTL_MS = 8_000;
const RECENT_TTL_MS = 90_000;
const SESSION_TTL_MS = 10 * 60_000;
const MAX_SESSIONS = 128;
const MAX_RECENT = 48;
const VISIBLE_LIMIT = 12;
const RATE_WINDOW_MS = 10_000;
const RATE_LIMIT = 32;
const MAX_BODY_BYTES = 512;
const SESSION_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KINDS = new Set(['drilling', 'extracted', 'collapsed', 'stopped']);
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
const JSON_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i;

function sessionKey(value) {
  return typeof value === 'string' && SESSION_PATTERN.test(value) ? value.toLowerCase() : null;
}

function parseEvent(input) {
  if (!input || Array.isArray(input) || typeof input !== 'object' || Object.keys(input).length !== 5) return null;
  const { session, rig, round, kind, multiplier } = input;
  const key = sessionKey(session);
  if (!key || (rig !== 'A' && rig !== 'B') || typeof round !== 'string' || !/^[1-9]\d{0,19}$/.test(round) || !KINDS.has(kind)) return null;
  if (!Number.isFinite(multiplier) || multiplier < 1 || multiplier > 100) return null;
  return { key, rig, round: BigInt(round), kind, multiplier };
}

export function createPracticeActivity({ now = Date.now } = {}) {
  const sessions = new Map();
  const recent = [];
  const aliasKey = randomBytes(32);

  function prune(at) {
    for (const [key, state] of sessions) {
      if (at - state.updatedAt >= SESSION_TTL_MS) sessions.delete(key);
    }
    while (recent.length && at - recent.at(-1).event.at >= RECENT_TTL_MS) recent.pop();
  }

  function record(input) {
    const update = parseEvent(input);
    if (!update) return 'invalid';
    const { key, rig, round, kind, multiplier } = update;
    const at = now();
    prune(at);
    let state = sessions.get(key);
    if (!state) {
      const fingerprint = createHmac('sha256', aliasKey).update(key).digest('hex');
      state = { fingerprint, miner: `Miner ${fingerprint.slice(0, 4)}`, rigs: new Map(), updatedAt: at, window: at, writes: 0 };
      if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
      sessions.set(key, state);
    }
    if (at - state.window >= RATE_WINDOW_MS) {
      state.window = at;
      state.writes = 0;
    }
    if (state.writes >= RATE_LIMIT) return 'limited';
    state.writes++;

    const previous = state.rigs.get(rig);
    if (previous) {
      if (round < previous.round) return 'accepted';
      if (round === previous.round && (previous.kind !== 'drilling' || (kind === 'drilling' && multiplier < previous.multiplier))) return 'accepted';
    } else if (recent.some((row) => row.key === key && row.event.rig === rig && row.round >= round)) return 'accepted';

    state.rigs.set(rig, { round, kind, multiplier, updatedAt: at });
    state.updatedAt = at;
    sessions.delete(key);
    sessions.set(key, state);

    if (kind !== 'drilling') {
      recent.unshift({ key, round, event: { id: randomUUID(), miner: state.miner, rig, kind, multiplier, at } });
      if (recent.length > MAX_RECENT) recent.pop();
    }
    return 'accepted';
  }

  function snapshot(viewer) {
    const key = sessionKey(viewer);
    const at = now();
    prune(at);
    const active = [];
    for (const [session, state] of sessions) {
      if (session === key) continue;
      for (const [rig, position] of state.rigs) {
        if (position.kind !== 'drilling' || at - position.updatedAt >= ACTIVE_TTL_MS) continue;
        active.push({ id: `${state.fingerprint.slice(4, 28)}-${rig}`, miner: state.miner, rig, multiplier: position.multiplier, updatedAt: position.updatedAt });
      }
    }
    active.sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      active: active.slice(0, VISIBLE_LIMIT),
      recent: recent.filter((row) => row.key !== key).slice(0, VISIBLE_LIMIT).map((row) => ({ ...row.event })),
    };
  }

  return { record, snapshot };
}

function isSameOrigin(request) {
  const { host, origin, 'sec-fetch-site': fetchSite } = request.headers;
  if (!LOOPBACK_HOST.test(host ?? '') || (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none')) return false;
  if (!origin) return request.method !== 'POST';
  try {
    return origin === new URL(`http://${host}`).origin;
  } catch {
    return false;
  }
}

function readJson(request) {
  return new Promise((finish) => {
    let bytes = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        chunks.length = 0;
        finish({ status: 413 });
        return;
      }
      chunks.push(chunk);
    });
    request.once('end', () => {
      if (bytes > MAX_BODY_BYTES) return;
      try {
        const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
        finish({ value: JSON.parse(json) });
      } catch {
        finish({ status: 400 });
      }
    });
    request.once('error', () => finish({ status: 400 }));
  });
}

function reject(request, response, status, error) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (request.method === 'POST') headers.Connection = 'close';
  if (status === 429) headers['Retry-After'] = String(RATE_WINDOW_MS / 1_000);
  request.resume();
  response.writeHead(status, headers);
  response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ error }));
}

export async function servePracticeActivity(request, response, activity) {
  if (!['GET', 'HEAD', 'POST'].includes(request.method)) {
    response.setHeader('Allow', 'GET, HEAD, POST');
    reject(request, response, 405, 'Method not allowed.');
    return;
  }
  if (!isSameOrigin(request)) {
    reject(request, response, 403, 'Same-origin practice requests only.');
    return;
  }
  if (request.method !== 'POST') {
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', Vary: 'X-Practice-Session' });
    response.end(request.method === 'HEAD' ? undefined : JSON.stringify(activity.snapshot(request.headers['x-practice-session'])));
    return;
  }
  if (!JSON_TYPE.test(request.headers['content-type'] ?? '')) {
    reject(request, response, 415, 'Expected an application/json request.');
    return;
  }
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
    reject(request, response, 413, 'Practice request is too large.');
    return;
  }
  const { value, status } = await readJson(request);
  if (response.destroyed) return;
  if (status) {
    reject(request, response, status, status === 413 ? 'Practice request is too large.' : 'Invalid JSON.');
    return;
  }
  const result = activity.record(value);
  if (result === 'limited') {
    reject(request, response, 429, 'Too many practice updates.');
    return;
  }
  if (result === 'invalid') {
    reject(request, response, 400, 'Invalid practice update.');
    return;
  }
  response.writeHead(204);
  response.end();
}
