const COOKIE = 'satminer_practice';
const TOKEN = /^[a-f0-9]{64}$/;
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
const JSON_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;
const EXPIRING_REQUEST_ID = /^(\d{13})\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX_BODY_BYTES = 2048;

function sameOrigin(request, publicOrigin) {
  const { host, origin, 'sec-fetch-site': site } = request.headers;
  if (site && site !== 'same-origin' && site !== 'none') return false;
  if (publicOrigin) return origin ? origin === publicOrigin : request.method === 'GET';
  if (!LOCAL_HOST.test(host ?? '')) return false;
  if (!origin) return request.method === 'GET';
  return origin === `http://${host.toLowerCase()}`;
}

function readToken(request) {
  const matches = (request.headers.cookie ?? '').split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${COOKIE}=`));
  const token = matches.length === 1 ? matches[0].slice(COOKIE.length + 1) : '';
  return TOKEN.test(token) ? token : null;
}

function readJson(request) {
  return new Promise((resolve) => {
    let length = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      length += chunk.length;
      if (length <= MAX_BODY_BYTES) chunks.push(chunk);
      else resolve({ status: 413 });
    });
    request.once('end', () => {
      if (length > MAX_BODY_BYTES) return;
      try {
        const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length)));
        resolve(input && typeof input === 'object' && !Array.isArray(input) ? { input } : { status: 400 });
      } catch { resolve({ status: 400 }); }
    });
    request.once('error', () => resolve({ status: 400 }));
    request.once('close', () => resolve({ status: 400 }));
  });
}

function reject(response, status, message) {
  response.writeHead(status);
  response.end(JSON.stringify({ message }));
}

export async function serveMiningLedger(request, response, path, ledger, { publicOrigin, authorizeSessionOpen } = {}) {
  const method = path === '/api/practice/ledger' ? 'GET' : 'POST';
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Vary', 'Cookie');
  if (request.method !== method) {
    request.resume();
    response.setHeader('Allow', method);
    reject(response, 405, 'Method not allowed.');
    return;
  }
  if (!sameOrigin(request, publicOrigin)) {
    request.resume();
    reject(response, 403, 'Same-origin practice requests only.');
    return;
  }

  let input;
  if (method === 'POST') {
    const invalidType = !JSON_TYPE.test(request.headers['content-type'] ?? '');
    if (invalidType || Number(request.headers['content-length']) > MAX_BODY_BYTES) {
      response.setHeader('Connection', 'close');
      request.resume();
      reject(response, invalidType ? 415 : 413, invalidType ? 'Expected an application/json request.' : 'Practice request is too large.');
      return;
    }
    const body = await readJson(request);
    if (response.destroyed) return;
    if (body.status) {
      if (body.status === 413) response.setHeader('Connection', 'close');
      reject(response, body.status, body.status === 413 ? 'Practice request is too large.' : 'Invalid practice request.');
      return;
    }
    input = body.input;
  }

  const token = readToken(request);
  try {
    let snapshot;
    if (path === '/api/practice/ledger/session') {
      if (Object.keys(input).length) { reject(response, 400, 'Expected an empty session request.'); return; }
      if (token) {
        try { snapshot = await ledger.read(token); }
        catch (error) { if (error.status !== 401) throw error; }
      }
      if (!snapshot) {
        const retryAfter = authorizeSessionOpen?.(request) ?? 0;
        if (retryAfter > 0) {
          response.setHeader('Retry-After', String(retryAfter));
          reject(response, 429, 'Too many new practice sessions. Try again shortly.');
          return;
        }
        const opened = await ledger.open();
        const secure = publicOrigin ? '; Secure' : '';
        response.setHeader('Set-Cookie', `${COOKIE}=${opened.token}; HttpOnly; SameSite=Strict; Path=/api/practice/ledger; Max-Age=2592000${secure}`);
        snapshot = opened.snapshot;
      }
    } else if (!token) { reject(response, 401, 'Open a server practice session first.'); return; }
    else if (method === 'GET') snapshot = await ledger.read(token);
    else {
      const expiry = publicOrigin && typeof input.requestId === 'string' && EXPIRING_REQUEST_ID.exec(input.requestId);
      if (publicOrigin && (!expiry || Number(expiry[1]) !== input.expiresAt)) {
        reject(response, 400, 'Hosted practice actions require a timestamped request ID.');
        return;
      }
      snapshot = await ledger.act(token, input);
    }
    response.end(JSON.stringify({ snapshot, serverTime: snapshot.serverTime }, (_, value) => (
      typeof value === 'bigint' ? value.toString() : value
    )));
  } catch (error) {
    const expected = [400, 401, 409, 429].includes(error?.status);
    reject(response, expected ? error.status : 503, expected ? error.message : 'Server practice is temporarily unavailable.');
  }
}
