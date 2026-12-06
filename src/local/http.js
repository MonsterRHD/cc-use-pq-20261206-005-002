import { createServer } from 'node:http';
import { MAX_SAMPLES } from '../wire/envelope.js';
import { malformed, Problem, utf8Json } from '../wire/fields.js';

const MAX_BODY = 8 * 1024;
const id = '([A-Za-z0-9][A-Za-z0-9_-]{0,63})';
const shipmentPath = '/v1/shipments/' + id;
const legPath = shipmentPath + '/legs/' + id;
const permitPath = shipmentPath + '/permits/' + id;
const stationPath = '/v1/stations/' + id;

function target(url) {
  if (!url || url.length > 2048 || !/^\/[A-Za-z0-9/_-]+(?:\?[^#]*)?$/.test(url)) {
    malformed('request target must be an origin-form gateway path');
  }
  const mark = url.indexOf('?');
  const path = mark === -1 ? url : url.slice(0, mark);
  const query = new URLSearchParams(mark === -1 ? '' : url.slice(mark + 1));
  return { path, query };
}

function pagination(query, lower, upper) {
  for (const key of query.keys()) {
    if (key !== 'after' && key !== 'limit') {
      malformed('unknown pagination parameter');
    }
  }
  return {
    after: pageNumber(query, 'after', lower, upper, lower),
    limit: pageNumber(query, 'limit', 1, 100, 25),
  };
}

function pageNumber(query, key, lower, upper, fallback) {
  const values = query.getAll(key);
  if (!values.length) return fallback;
  const value = values[0];
  const result = Number(value);
  if (values.length !== 1 || !/^(?:-1|0|[1-9][0-9]{0,15})$/.test(value) ||
      !Number.isSafeInteger(result) || result < lower || result > upper) {
    malformed(key + ' must be one integer between ' + lower + ' and ' + upper);
  }
  return result;
}

function receiptPaging(query) {
  for (const key of query.keys()) {
    if (key !== 'after' && key !== 'limit' && key !== 'leg') {
      malformed('unknown receipt query parameter: ' + key);
    }
  }
  const after = pageNumber(query, 'after', 0, Number.MAX_SAFE_INTEGER, 0);
  const limit = pageNumber(query, 'limit', 1, 100, 25);
  let leg = null;
  const legValues = query.getAll('leg');
  if (legValues.length) {
    if (legValues.length !== 1 || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(legValues[0])) {
      malformed('leg must be a valid identifier');
    }
    leg = legValues[0];
  }
  return { after, limit, leg };
}

function bodyTooLarge() {
  return new Problem(413, 'body_too_large', 'JSON messages must be at most ' + MAX_BODY + ' bytes');
}

async function readJson(request) {
  const mediaType = request.headers['content-type'];
  const encoding = request.headers['content-encoding'];
  if (encoding || typeof mediaType !== 'string' ||
      !/^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?$/i.test(mediaType)) {
    throw new Problem(415, 'unsupported_media', 'the gateway accepts uncompressed UTF-8 application/json');
  }
  const declared = request.headers['content-length'];
  if (declared && Number(declared) > MAX_BODY) {
    throw bodyTooLarge();
  }
  const bytes = await new Promise((resolve, reject) => {
    let length = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      length += chunk.length;
      if (length <= MAX_BODY) {
        chunks.push(chunk);
      } else {
        reject(bodyTooLarge());
      }
    });
    request.once('end', () => {
      if (length <= MAX_BODY) resolve(Buffer.concat(chunks, length));
    });
    request.once('error', reject);
    request.once('aborted', () => reject(new Problem(400, 'body_aborted', 'request body was interrupted')));
  });
  return utf8Json(bytes);
}

function send(response, status, body, extra = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  });
  response.end(payload);
}

const routeDefinitions = [
  {
    method: 'POST', pattern: '/v1/messages', acceptsBody: true,
    handle(gateway, input) {
      const result = gateway.ingest(input.body);
      const status = { duplicate: 200, accepted: 201, quarantined: 202, closed: 409 }[result.disposition];
      return [status, result];
    },
  },
  {
    method: 'POST', pattern: legPath + '/review', acceptsBody: true,
    handle(gateway, { auth, params: [shipment, leg], body }) {
      const result = gateway.review(auth, shipment, leg, body);
      return [result.replayed ? 200 : 201, result];
    },
  },
  {
    method: 'POST', pattern: shipmentPath + '/permits', acceptsBody: true,
    handle(gateway, { auth, params: [shipment], body }) {
      const result = gateway.issue(auth, shipment, body);
      return [result.replayed ? 200 : 201, result];
    },
  },
  {
    method: 'POST', pattern: permitPath + '/redeem', acceptsBody: true,
    handle(gateway, { auth, params: [shipment, permit], body }) {
      const result = gateway.redeem(auth, shipment, permit, body);
      return [result.replayed ? 200 : 201, result];
    },
  },
  {
    method: 'GET', pattern: shipmentPath,
    handle(gateway, { auth, params: [shipment] }) {
      return [200, gateway.status(auth, shipment)];
    },
  },
  {
    method: 'GET', pattern: permitPath,
    handle(gateway, { auth, params: [shipment, permit] }) {
      return [200, gateway.proof(auth, shipment, permit)];
    },
  },
  {
    method: 'GET', pattern: legPath + '/evidence/([0-9a-f]{64})',
    handle(gateway, { auth, params: [shipment, leg, digest] }) {
      return [200, gateway.evidence(auth, shipment, leg, digest)];
    },
  },
  {
    method: 'GET', pattern: legPath + '/evidence', lower: -2, upper: MAX_SAMPLES - 1,
    handle(gateway, { auth, params: [shipment, leg], page }) {
      return [200, gateway.canonical(auth, shipment, leg, page.after, page.limit)];
    },
  },
  {
    method: 'GET', pattern: shipmentPath + '/audit', lower: 0, upper: Number.MAX_SAFE_INTEGER,
    handle(gateway, { auth, params: [shipment], page }) {
      return [200, gateway.audit(auth, shipment, page.after, page.limit)];
    },
  },
  {
    method: 'POST', pattern: stationPath + '/messages', acceptsBody: true,
    handle(gateway, { auth, params: [site], body }) {
      const result = gateway.stationIngest(auth, site, body);
      return [result.disposition === 'duplicate' ? 200 : 201, result];
    },
  },
  {
    method: 'POST', pattern: stationPath + '/ack', acceptsBody: true,
    handle(gateway, { params: [site], body }) {
      return [200, gateway.stationAck(site, body)];
    },
  },
  {
    method: 'GET', pattern: stationPath + '/receipts', query: 'receipts',
    handle(gateway, { auth, params: [site], query }) {
      const page = receiptPaging(query);
      return [200, gateway.stationReceipts(auth, site, page.after, page.limit, page.leg)];
    },
  },
  {
    method: 'POST', pattern: legPath + '/grants', acceptsBody: true,
    handle(gateway, { auth, params: [shipment, leg], body }) {
      const result = gateway.grantAuthority(auth, shipment, leg, body);
      return [result.replayed ? 200 : 201, result];
    },
  },
  {
    method: 'POST', pattern: legPath + '/transfers', acceptsBody: true,
    handle(gateway, { auth, params: [shipment, leg], body }) {
      const result = gateway.transferAuthority(auth, shipment, leg, body);
      return [result.replayed ? 200 : 201, result];
    },
  },
  {
    method: 'GET', pattern: legPath + '/transfers',
    handle(gateway, { auth, params: [shipment, leg] }) {
      return [200, gateway.authority(auth, shipment, leg)];
    },
  },
  {
    method: 'POST', pattern: legPath + '/merge',
    handle(gateway, { auth, params: [shipment, leg] }) {
      return [200, gateway.mergeLeg(auth, shipment, leg)];
    },
  },
  {
    method: 'GET', pattern: legPath + '/reception',
    handle(gateway, { auth, params: [shipment, leg] }) {
      return [200, gateway.legReception(auth, shipment, leg)];
    },
  },
  {
    method: 'GET', pattern: shipmentPath + '/reception',
    handle(gateway, { auth, params: [shipment] }) {
      return [200, gateway.shipmentReception(auth, shipment)];
    },
  },
  {
    method: 'POST', pattern: legPath + '/local-review', acceptsBody: true,
    handle(gateway, { auth, params: [shipment, leg], body }) {
      const result = gateway.localReview(auth, shipment, leg, body);
      return [result.replayed ? 200 : 201, result];
    },
  },
  {
    method: 'GET', pattern: legPath + '/local-reviews',
    handle(gateway, { auth, params: [shipment, leg] }) {
      return [200, gateway.localReviews(auth, shipment, leg)];
    },
  },
  {
    method: 'GET', pattern: legPath + '/local-reviews/' + id,
    handle(gateway, { auth, params: [shipment, leg, witness] }) {
      return [200, gateway.localReviewStatus(auth, shipment, leg, witness)];
    },
  },
  {
    method: 'POST', pattern: legPath + '/local-reviews/' + id + '/adopt',
    handle(gateway, { auth, params: [shipment, leg, witness] }) {
      const result = gateway.adoptLocalReview(auth, shipment, leg, witness);
      return [result.replayed ? 200 : 201, result];
    },
  },
].map(({ pattern, ...route }) => ({ ...route, match: new RegExp('^' + pattern + '$') }));

async function dispatch(gateway, request, response) {
  const { path, query } = target(request.url);
  const matches = [];
  for (const route of routeDefinitions) {
    const params = route.match.exec(path)?.slice(1);
    if (params) matches.push({ route, params });
  }
  const selected = matches.find(({ route }) => route.method === request.method);
  if (!selected) {
    if (matches.length) {
      const allow = [...new Set(matches.map(({ route }) => route.method))].join(', ');
      return send(response, 405, { error: 'method_not_allowed' }, { allow, connection: 'close' });
    }
    send(response, 404, { error: 'route_not_found' }, { connection: 'close' });
    return;
  }
  const { route, params } = selected;
  const auth = request.headers.authorization;
  const page = route.lower === undefined ? undefined : pagination(query, route.lower, route.upper);
  if (!page && !route.query && query.size) {
    malformed('this endpoint does not accept query parameters');
  }
  if (!route.acceptsBody && (request.headers['transfer-encoding'] || Number(request.headers['content-length']))) {
    malformed('this endpoint does not accept a request body');
  }
  const body = route.acceptsBody ? await readJson(request) : undefined;
  const [status, result] = route.handle(gateway, { auth, params, page, query, body });
  return send(response, status, result);
}

export function gatewayServer(gateway, onError = console.error) {
  const server = createServer({
    maxHeaderSize: 4096,
    requestTimeout: 10_000,
    headersTimeout: 5_000,
    connectionsCheckingInterval: 1_000,
    keepAliveTimeout: 3_000,
  }, (request, response) => {
    dispatch(gateway, request, response).catch((error) => {
      if (error instanceof Problem) {
        const extra = request.complete ? {} : { connection: 'close' };
        if (error.status === 503) extra['retry-after'] = '1';
        send(response, error.status, error.body(), extra);
        return;
      }
      onError(error);
      send(response, 500, { error: 'internal_error' }, { connection: 'close' });
    });
  });
  server.maxConnections = 128;
  server.maxRequestsPerSocket = 100;
  return server;
}
