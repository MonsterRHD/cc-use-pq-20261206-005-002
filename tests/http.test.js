import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { closeServer, listenLocally, requestGateway } from '../samples/client.js';
import { SHIPMENT } from '../samples/route.js';
import { gatewayServer } from '../src/local/http.js';
import { statementDigest } from '../src/wire/envelope.js';
import { ready, setup } from './support.js';

const shipmentPath = '/v1/shipments/' + SHIPMENT;

async function serverFor(t, ctx) {
  const warnings = [];
  const server = gatewayServer(ctx.gateway, (error) => warnings.push(error));
  const baseUrl = await listenLocally(server);
  t.after(async () => {
    await closeServer(server);
    assert.deepEqual(warnings, []);
  });
  return { request: requestGateway(baseUrl), baseUrl };
}

function post(client, path, data, auth) {
  return client(path, { method: 'POST', data, auth });
}

function streamedPost(baseUrl, chunks) {
  return new Promise((resolve, reject) => {
    const call = request(baseUrl + '/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    }, (response) => {
      const parts = [];
      response.on('data', (part) => parts.push(part));
      response.once('end', () => resolve({
        status: response.statusCode,
        body: JSON.parse(Buffer.concat(parts)),
      }));
      response.once('error', reject);
    });
    call.once('error', reject);
    for (const chunk of chunks) call.write(chunk);
    call.end();
  });
}

test('wire limits, codecs and operator scopes are enforced at the normal network entry point', async (t) => {
  const ctx = setup(t);
  const { request: client, baseUrl } = await serverFor(t, ctx);
  const authorized = ctx.auth['origin-desk'];
  const status = await client(shipmentPath);
  assert.equal(status.status, 401);
  assert.equal(status.headers.get('cache-control'), 'no-store');
  const outsider = await client(shipmentPath, { auth: ctx.auth['other-desk'] });
  assert.equal(outsider.status, 403);
  assert.equal((await client(shipmentPath + '/audit?after=0&after=1', { auth: authorized })).status, 400);
  assert.equal((await client(shipmentPath + '/audit?limit=101', { auth: authorized })).status, 400);
  assert.equal((await client(shipmentPath + '/audit?after=-1', { auth: authorized })).status, 400);
  assert.equal((await client(shipmentPath + '?after=0', { auth: authorized })).status, 400);
  const method = await client('/v1/messages');
  assert.equal(method.status, 405);
  assert.equal(method.headers.get('allow'), 'POST');
  const compressed = await client('/v1/messages', {
    method: 'POST', data: {}, headers: { 'content-encoding': 'gzip' },
  });
  assert.equal(compressed.status, 415);
  const broken = await client('/v1/messages', {
    method: 'POST', body: new Uint8Array([0x7b, 0xff, 0x7d]), headers: { 'content-type': 'application/json' },
  });
  assert.equal(broken.status, 400);
  const ambig = await client('/v1/messages', {
    method: 'POST', body: '{"statement":{},"statement":{}}', headers: { 'content-type': 'application/json' },
  });
  assert.equal(ambig.body.detail, 'JSON object fields must be unique');
  const oversized = await post(client, '/v1/messages', { body: 'z'.repeat(8_200) });
  assert.equal(oversized.status, 413);
  const streamed = await streamedPost(baseUrl, ['{"large":"', 'z'.repeat(4_150), 'z'.repeat(4_150), '"}']);
  assert.equal(streamed.status, 413);
  assert.equal(streamed.body.error, 'body_too_large');
  assert.deepEqual((await client(shipmentPath + '/audit', { auth: authorized })).body.entries, []);
});

test('two operators racing to consume one online permit cannot both receive a new redemption', async (t) => {
  const ctx = setup(t);
  ready(ctx);
  const { request: client } = await serverFor(t, ctx);
  const issued = await post(client, shipmentPath + '/permits', { requestId: 'http_issue', ttlMs: 6_000 }, ctx.auth['origin-desk']);
  assert.equal(issued.status, 201);
  const path = shipmentPath + '/permits/' + issued.body.permit.id;
  const submissions = [
    { auth: ctx.auth['arrival-desk'], requestId: 'desk_1' },
    { auth: ctx.auth['relief-desk'], requestId: 'desk_2' },
  ];
  const attempts = await Promise.all(submissions.map(({ auth, requestId }) =>
    post(client, path + '/redeem', { requestId }, auth)));
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [201, 409]);
  const winnerIndex = attempts.findIndex(({ status }) => status === 201);
  const winner = submissions[winnerIndex];
  const receipt = attempts[winnerIndex].body;
  const retry = await post(client, path + '/redeem', { requestId: winner.requestId }, winner.auth);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, { ...receipt, replayed: true });
  assert.equal(attempts[1 - winnerIndex].body.error, 'permit_already_redeemed');
  const proof = await client(path, { auth: ctx.auth['border-desk'] });
  assert.equal(proof.body.proof.digest, issued.body.permit.proofDigest);
  assert.deepEqual(proof.body.redemption, receipt.redemption);
});

async function startProcess(configPath, database) {
  const child = spawn(process.execPath, ['src/main.js', '--config', configPath, '--database', database, '--port', '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let errors = '';
  child.stderr.on('data', (chunk) => { errors += chunk; });
  const output = createInterface({ input: child.stdout });
  let timer;
  try {
    const announcement = await Promise.race([
      once(output, 'line').then(([line]) => JSON.parse(line)),
      exited.then(([code]) => { throw new Error('gateway exited during startup (' + code + '): ' + errors); }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('gateway startup timed out: ' + errors)), 5_000);
      }),
    ]);
    return {
      child,
      exited,
      client: requestGateway('http://127.0.0.1:' + announcement.port),
    };
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  } finally {
    clearTimeout(timer);
    output.close();
  }
}

test('acknowledged out-of-order evidence and a committed revocation survive abrupt server termination', async (t) => {
  const ctx = setup(t);
  const configPath = join(dirname(ctx.database), 'registry.json');
  writeFileSync(configPath, JSON.stringify(ctx.config));
  let running = await startProcess(configPath, ctx.database);
  t.after(async () => {
    running.child.kill('SIGKILL');
    await running.exited;
  });
  const { samples, seal } = ctx.messages(ctx.west);
  const accept = (value) => post(running.client, '/v1/messages', value);
  const confirmation = await accept(seal);
  assert.equal(confirmation.status, 201);
  assert.equal((await accept(samples[2])).status, 201);
  running.child.kill('SIGKILL');
  await running.exited;
  running = await startProcess(configPath, ctx.database);
  const replay = await accept(seal);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.receivedAt, confirmation.body.receivedAt);
  const checks = await running.client(shipmentPath, { auth: ctx.auth['border-desk'] });
  assert.deepEqual(checks.body.legs[0].evidence.missing, [{ from: 0, through: 1 }]);
  for (const sample of samples.slice(0, 2)) assert.equal((await accept(sample)).status, 201);
  const east = ctx.messages(ctx.east);
  for (const message of [...east.samples, east.seal]) assert.equal((await accept(message)).status, 201);
  for (const [leg, proof] of [[ctx.west, seal], [ctx.east, east.seal]]) {
    const witness = await post(running.client, shipmentPath + '/legs/' + leg.id + '/review', {
      requestId: 'process_' + leg.id, sealDigest: statementDigest(proof.statement), decision: 'approve', note: '',
    }, ctx.auth[leg.to + '-desk']);
    assert.equal(witness.status, 201);
  }
  const issue = await post(running.client, shipmentPath + '/permits', {
    requestId: 'process_permit', ttlMs: 6_000,
  }, ctx.auth['origin-desk']);
  assert.equal(issue.status, 201);
  const conflict = await accept(ctx.sample(ctx.east, 1, 75_000, { temperature: 12_500 }));
  assert.equal(conflict.status, 202);
  running.child.kill('SIGKILL');
  await running.exited;
  running = await startProcess(configPath, ctx.database);
  const permitPath = shipmentPath + '/permits/' + issue.body.permit.id;
  const result = await post(running.client, permitPath + '/redeem', { requestId: 'process_redeem' }, ctx.auth['arrival-desk']);
  assert.equal(result.status, 409);
  assert.equal(result.body.status, 'revoked');
  const audit = await running.client(shipmentPath + '/audit', { auth: ctx.auth['arrival-desk'] });
  assert.deepEqual(audit.body.entries.slice(-2).map(({ event }) => event), ['leg_quarantined', 'permit_revoked']);
});
