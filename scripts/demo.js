import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestGateway, listenLocally, closeServer } from '../samples/client.js';
import { ROUTE_EPOCH, SHIPMENT, syntheticRoute } from '../samples/route.js';
import { createGateway } from '../src/gateway.js';
import { gatewayServer } from '../src/local/http.js';
import { statementDigest } from '../src/wire/envelope.js';

const fixtures = syntheticRoute();
const folder = await mkdtemp(join(tmpdir(), 'coldchain-demo-'));
let gateway;
let server;
const shipmentPath = '/v1/shipments/' + SHIPMENT;

try {
  gateway = createGateway({
    config: fixtures.config,
    database: join(folder, 'ledger.sqlite'),
    clock: () => ROUTE_EPOCH + 400_000,
  });
  server = gatewayServer(gateway);
  const api = requestGateway(await listenLocally(server));
  async function post(path, data, expected, auth) {
    const response = await api(path, { method: 'POST', data, auth });
    assert.equal(response.status, expected, JSON.stringify(response.body));
    return response.body;
  }

  const firstDesk = fixtures.auth['origin-desk'];
  const arrivalDesk = fixtures.auth['arrival-desk'];
  const requestId = 'dispatch_01';
  const issue = { requestId, ttlMs: 60_000 };
  const legs = fixtures.config.shipments[0].legs;
  const blocked = await post(shipmentPath + '/permits', issue, 409, firstDesk);
  assert.equal(blocked.error, 'shipment_on_hold');
  assert.deepEqual(blocked.blockers.map(({ reasons }) => reasons), [['awaiting_seal'], ['awaiting_seal']]);

  for (const leg of legs) {
    const { samples, seal } = fixtures.messages(leg);
    await post('/v1/messages', seal, 201);
    await post('/v1/messages', samples[2], 201);
    const pending = await api(shipmentPath, { auth: firstDesk });
    const evidence = pending.body.legs.find(({ legId }) => legId === leg.id).evidence;
    assert.deepEqual(evidence.missing, [{ from: 0, through: 1 }]);
    await post('/v1/messages', samples[0], 201);
    await post('/v1/messages', samples[1], 201);
    const retry = await post('/v1/messages', samples[2], 200);
    assert.equal(retry.disposition, 'duplicate');
    await post(shipmentPath + '/legs/' + leg.id + '/review', {
      requestId: 'witness_' + leg.id,
      sealDigest: statementDigest(seal.statement),
      decision: 'approve',
      note: '',
    }, 201, fixtures.auth[leg.to + '-desk']);
  }

  const { permit } = await post(shipmentPath + '/permits', issue, 201, firstDesk);
  const permitPath = shipmentPath + '/permits/' + permit.id;
  const proof = await api(permitPath, { auth: arrivalDesk });
  assert.equal(proof.status, 200);
  assert.equal(proof.body.proof.digest, permit.proofDigest);
  const redeem = { requestId: 'receive_01' };
  const redeemed = await post(permitPath + '/redeem', redeem, 201, arrivalDesk);
  assert.equal(redeemed.permit.status, 'redeemed');
  assert.equal(redeemed.redemption.site, 'arrival');

  const signedDispute = fixtures.sample(legs[1], 1, 75_000, { temperature: 12_800 });
  await post('/v1/messages', signedDispute, 202);
  const current = await api(shipmentPath, { auth: arrivalDesk });
  assert.equal(current.body.operationalState, 'released');
  assert.equal(current.body.releaseDisputed, true);
  const second = await post(shipmentPath + '/permits', { ...issue, requestId: 'dispatch_02' }, 409, firstDesk);
  assert.equal(second.error, 'shipment_released');
  console.log(JSON.stringify({
    incompleteRelease: blocked.error,
    originalRelease: redeemed.permit.status,
    proofDigest: permit.proofDigest,
    disputeRecorded: current.body.releaseDisputed,
    secondIssue: second.error,
  }, null, 2));
} finally {
  if (server?.listening) await closeServer(server);
  gateway?.close();
  await rm(folder, { recursive: true, force: true });
}
