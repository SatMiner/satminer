import { createServer } from 'node:http';

const host = '127.0.0.1';
const maxBodyBytes = 4096;
const methods = new Map([['/session', 'POST'], ['/snapshot', 'GET'], ['/actions', 'POST']]);
const token = /^Bearer ([a-f0-9]{64})$/;
const jsonContent = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const allowedStatuses = new Set([400, 401, 403, 409, 429]);

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

async function readJson(request) {
  if (!jsonContent.test(request.headers['content-type'] ?? '')) {
    throw failure(415, 'Expected a JSON request.');
  }
  if (Number(request.headers['content-length']) > maxBodyBytes) throw failure(413, 'Devnet request too large.');
  let size = 0;
  const chunks = [];
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    size += part.byteLength;
    if (size > maxBodyBytes) throw failure(413, 'Devnet request too large.');
    chunks.push(part);
  }
  try {
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Expected an object.');
    return payload;
  } catch {
    throw failure(400, 'Invalid devnet request.');
  }
}

/** Start the local devnet E2E transport. No public routes or browser origin access. */
export async function openDevnetRoundApi(rounds) {
  if (!rounds || !['open', 'read', 'act'].every((method) => typeof rounds[method] === 'function')) {
    throw new TypeError('A devnet rounds ledger is required.');
  }
  const server = createServer({ maxHeaderSize: 4096, requestTimeout: 8000, headersTimeout: 5000 }, async (request, response) => {
    function send(status, value) {
      request.resume();
      if (response.destroyed || response.writableEnded) return;
      response.statusCode = status;
      response.end(JSON.stringify(value, (_, field) => typeof field === 'bigint' ? field.toString() : field));
    }
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (request.headers.host !== `${host}:${server.address().port}`
        || request.headers.origin || request.headers['sec-fetch-site']) {
      send(403, { message: 'Local devnet harness only.' });
      return;
    }
    const method = methods.get(request.url);
    if (!method) { send(404, { message: 'Unknown devnet route.' }); return; }
    if (request.method !== method) {
      response.setHeader('Allow', method);
      send(405, { message: 'Method not allowed.' });
      return;
    }
    const bearer = token.exec(request.headers.authorization ?? '')?.[1];
    if (request.url !== '/session' && !bearer) { send(401, { message: 'Devnet session required.' }); return; }
    try {
      const data = request.url === '/session' ? await rounds.open(await readJson(request))
        : request.url === '/snapshot' ? await rounds.read(bearer)
        : await rounds.act(bearer, await readJson(request));
      send(200, data);
    } catch (error) {
      const safe = allowedStatuses.has(error?.status) || [413, 415].includes(error?.status);
      send(safe ? error.status : 503, { message: safe ? error.message : 'Devnet ledger unavailable.' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => { server.removeListener('error', reject); resolve(); });
  });
  return {
    base: `http://${host}:${server.address().port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}
