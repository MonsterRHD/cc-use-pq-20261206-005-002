import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { requestGateway, listenLocally, closeServer } from '../samples/client.js';
import { ROUTE_EPOCH, SHIPMENT, syntheticRoute } from '../samples/route.js';
import { createGateway } from '../src/gateway.js';
import { gatewayServer } from '../src/local/http.js';
import { statementDigest } from '../src/wire/envelope.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = syntheticRoute();
for (const operator of fixtures.config.operators) {
  if (operator.id === 'border-desk') operator.capabilities.push('confirm', 'transfer');
  if (operator.id === 'arrival-desk') operator.capabilities.push('confirm');
}

const folder = mkdtempSync(join(tmpdir(), 'coldchain-cross-demo-'));
let now = ROUTE_EPOCH + 400_000;
let gateway;
let server;
const shipmentPath = '/v1/shipments/' + SHIPMENT;

try {
  gateway = createGateway({
    config: fixtures.config,
    database: join(folder, 'ledger.sqlite'),
    clock: () => now,
  });
  server = gatewayServer(gateway);
  const api = requestGateway(await listenLocally(server));
  async function post(path, data, auth, expected = 201) {
    const response = await api(path, { method: 'POST', data, auth });
    assert.equal(response.status, expected, JSON.stringify(response.body));
    return response.body;
  }
  const border = fixtures.auth['border-desk'];
  const hub = fixtures.auth['arrival-desk'];
  const origin = fixtures.auth['origin-desk'];
  const arrival = fixtures.auth['arrival-desk'];

  // Five samples over the border leg; policy-safe spacing.
  const offsets = [10_000, 38_000, 66_000, 94_000, 122_000];
  const samples = offsets.map((offset, seq) => fixtures.sample(fixtures.config.shipments[0].legs[0], seq, offset));
  const seal = fixtures.seal(fixtures.config.shipments[0].legs[0], samples);
  const sealDigest = statementDigest(seal.statement);
  const allDigests = [seal, ...samples].map((message) => statementDigest(message.statement));

  // The rear distribution station is granted a concurrent reception range.
  const grant = await post(shipmentPath + '/legs/west/grants', {
    requestId: 'demo-grant-hub', site: 'arrival', seqFrom: 2, seqThrough: 4, includeSeal: true, note: '',
  }, border);
  console.log('authority grant:', grant.grant.site, 'slots', grant.grant.seqFrom + '..' + grant.grant.seqThrough);

  // Border station stores its share and hands the device durable receipts.
  const borderReceipts = [];
  for (const message of [seal, samples[0], samples[1], samples[2]]) {
    const result = await post('/v1/stations/border/messages', message, border);
    borderReceipts.push(result.receipt);
  }
  console.log('border durable receipts:', borderReceipts.length,
    'slots', borderReceipts.map((r) => r.slot).join(','));

  // Border personnel witness the locally visible seal while the link is down.
  const localWitness = await post(shipmentPath + '/legs/west/local-review', {
    requestId: 'demo-border-local-witness', sealDigest, decision: 'approve',
    note: '断线中口岸核验本地封签',
  }, border);
  console.log('offline witness before merge:',
    localWitness.witness.sufficiency.verdict, '->', localWitness.witness.sufficiency.reasons.join('|') || 'ok');

  now += 5_000;
  // Rear station stores overlapping seq-2/seal plus its unique seq-3/4.
  const hubReceipts = [];
  for (const message of [seal, samples[2], samples[3], samples[4]]) {
    const result = await post('/v1/stations/arrival/messages', message, hub);
    hubReceipts.push(result.receipt);
  }
  console.log('rear-station durable receipts:', hubReceipts.length,
    'slots', hubReceipts.map((r) => r.slot).join(','));

  // Before the center merges, the coverage report names gaps and backfill owners.
  const coverageBefore = await api(shipmentPath + '/reception', { auth: origin });
  const westBefore = coverageBefore.body.legs.find((leg) => leg.legId === 'west');
  const owners = westBefore.backfill.flatMap((group) => group.entries)
    .map((entry) => ({ slot: entry.slot, owner: entry.responsibleSite, cleared: entry.deviceCacheCleared }));
  console.log('coverage before merge gaps:', JSON.stringify(westBefore.gaps));
  console.log('backfill responsibility:', JSON.stringify(owners));

  const ackBorder = await post('/v1/stations/border/ack', { requestId: 'demo-ack-border', digests: allDigests }, undefined, 200);
  const ackHub = await post('/v1/stations/arrival/ack', { requestId: 'demo-ack-hub', digests: allDigests }, undefined, 200);
  console.log('device ack receipts: border', ackBorder.receipts.length, 'rear', ackHub.receipts.length);

  // Links recover: the center merges both station stores.
  const mergeResponse = await api(shipmentPath + '/legs/west/merge', { method: 'POST', auth: origin });
  assert.equal(mergeResponse.status, 200, JSON.stringify(mergeResponse.body));
  const merge = mergeResponse.body;
  console.log('merge:', 'adopted', merge.adopted.length, 'duplicates', merge.duplicates,
    'conflict', merge.conflict?.code ?? 'none');

  const verdict = await api(
    shipmentPath + '/legs/west/local-reviews/' + localWitness.witness.id, { auth: origin });
  console.log('offline witness after merge:', verdict.body.sufficiency.verdict,
    '-', verdict.body.sufficiency.explanation);
  assert.equal(verdict.body.sufficiency.sufficient, true);

  const adoptResponse = await api(
    shipmentPath + '/legs/west/local-reviews/' + localWitness.witness.id + '/adopt',
    { method: 'POST', auth: border });
  assert.equal(adoptResponse.status, 201, JSON.stringify(adoptResponse.body));
  const adopt = adoptResponse.body;
  console.log('formal witness adopted from', adopt.review.site, 'request', adopt.review.requestId);

  // Complete the parallel east leg with the legacy single-station path.
  const east = fixtures.messages(fixtures.config.shipments[0].legs[1]);
  for (const message of [east.seal, ...east.samples.toReversed()]) {
    await post('/v1/messages', message, undefined, 201);
  }
  await post(shipmentPath + '/legs/east/review', {
    requestId: 'demo-east-review', sealDigest: statementDigest(east.seal.statement),
    decision: 'approve', note: '',
  }, arrival);

  const issued = await post(shipmentPath + '/permits', { requestId: 'demo-cross-permit', ttlMs: 60_000 }, origin);
  const permitId = issued.permit.id;
  const proofResponse = await api(shipmentPath + '/permits/' + permitId, { auth: arrival });
  const westPage = await api(shipmentPath + '/legs/west/evidence?limit=20', { auth: arrival });
  const eastPage = await api(shipmentPath + '/legs/east/evidence?limit=20', { auth: arrival });
  const bundle = {
    permit: proofResponse.body.permit,
    proof: proofResponse.body.proof,
    evidence: { west: westPage.body.evidence, east: eastPage.body.evidence },
  };
  const registryPath = join(folder, 'registry.json');
  const bundlePath = join(folder, 'audit-bundle.json');
  writeFileSync(registryPath, JSON.stringify(fixtures.config));
  writeFileSync(bundlePath, JSON.stringify(bundle));
  const verify = spawnSync(process.execPath, [join(root, 'src/main.js'), '--config', registryPath, '--verify', bundlePath], {
    encoding: 'utf8', cwd: root,
  });
  assert.equal(verify.status, 0, verify.stderr);
  console.log('offline verification:', verify.stdout.trim());

  const redeemed = await post(shipmentPath + '/permits/' + permitId + '/redeem',
    { requestId: 'demo-cross-redeem' }, arrival);
  const finalStatus = await api(shipmentPath, { auth: origin });
  console.log('final:', JSON.stringify({
    permit: redeemed.permit.status,
    redemptionSite: redeemed.redemption.site,
    operationalState: finalStatus.body.operationalState,
    proofDigest: issued.permit.proofDigest.slice(0, 12),
  }, null, 2));
} finally {
  if (server?.listening) await closeServer(server);
  gateway?.close();
  rmSync(folder, { recursive: true, force: true });
}
