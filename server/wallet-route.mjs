const MAX_BODY_BYTES = 128;
const JSON_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;

async function readInput(request) {
  let body;
  if (request.readableEnded) {
    body = typeof request.body === 'string' ? request.body : JSON.stringify(request.body);
  } else {
    const chunks = [];
    let length = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      length += chunk.length;
      if (length > MAX_BODY_BYTES) throw new Error('Invalid request size.');
      chunks.push(chunk);
    }
    body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length));
  }
  if (!body || Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error('Invalid request size.');
  const payload = JSON.parse(body);
  if (typeof payload?.address !== 'string' || (payload.refresh !== undefined && payload.refresh !== true)
    || Object.keys(payload).some((key) => key !== 'address' && key !== 'refresh')) throw new Error('Expected a wallet address.');
  return payload;
}

export async function serveWalletStats(request, response, readWalletStats, { publicOrigin } = {}) {
  function send(status, data) {
    request.resume();
    if (response.destroyed || response.writableEnded) return;
    response.statusCode = status;
    response.end(JSON.stringify(data));
  }

  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'private, no-store');
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return send(405, { message: 'Method not allowed.' });
  }
  const { host, origin, 'sec-fetch-site': site } = request.headers;
  const allowedOrigin = publicOrigin ?? (/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host ?? '') ? `http://${host}` : undefined);
  if (!allowedOrigin || origin !== allowedOrigin || (site && site !== 'same-origin' && site !== 'none')) {
    return send(403, { message: 'Open the console to read wallet balances.' });
  }
  if (!JSON_TYPE.test(request.headers['content-type'] ?? '')) return send(415, { message: 'Expected a JSON request.' });
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) return send(413, { message: 'Request is too large.' });

  let input;
  try { input = await readInput(request); }
  catch { return send(400, { message: 'Invalid wallet request.' }); }

  try {
    const stats = await readWalletStats(input.address, { refresh: input.refresh === true });
    return send(200, stats);
  } catch (error) {
    if (error?.code === 'invalid_address') return send(400, { message: 'Wallet balances are unavailable for this address.' });
    if (error?.code === 'busy') {
      response.setHeader('Retry-After', '5');
      return send(429, { message: 'Balance service is busy. Try again in a moment.' });
    }
    return send(503, { message: 'Wallet balances are unavailable. Try refreshing.' });
  }
}
