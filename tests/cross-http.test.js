import assert from 'node:assert/strict';
import test from 'node:test';
import { statementDigest } from '../src/wire/envelope.js';
import { gatewayServer } from '../src/local/http.js';
import { closeServer, listenLocally, requestGateway } from '../samples/client.js';
import { SHIPMENT } from '../samples/route.js';
import { setup } from './support.js';

const shipmentPath = '/v1/shipments/' + SHIPMENT;

function enableCrossCaps(config) {
  const operators = Object.fromEntries(config.operators.map((operator) => [operator.id, operator]));
  operators['border-desk'].capabilities.push('confirm', 'transfer');
  operators['arrival-desk'].capabilities.push('confirm');
}

function fiveSamples(ctx) {
  const offsets = [10_000, 38_000, 66_000, 94_000, 122_000];
  const samples = offsets.map((offset, seq) => ctx.sample(ctx.west, seq, offset));
  return { samples, seal: ctx.seal(ctx.west, samples) };
}

test('cross-station endpoints enforce station scope and drive confirmation, transfer, merge and witness over HTTP', async (t) => {
  const ctx = setup(t, { adjust: enableCrossCaps });
  const server = gatewayServer(ctx.gateway);
  const baseUrl = await listenLocally(server);
  t.after(async () => {
    await closeServer(server);
  });
  const client = requestGateway(baseUrl);
  const origin = ctx.auth['origin-desk'];
  const border = ctx.auth['border-desk'];
  const hub = ctx.auth['arrival-desk'];
  const { samples, seal } = fiveSamples(ctx);
  const sealDigest = statementDigest(seal.statement);
  const allDigests = [seal, ...samples].map((message) => statementDigest(message.statement));

  // Station intake requires a station operator credential bound to that station.
  const noAuth = await client('/v1/stations/border/messages', { method: 'POST', data: seal });
  assert.equal(noAuth.status, 401);
  const wrongSite = await client('/v1/stations/arrival/messages', { method: 'POST', data: seal, auth: border });
  assert.equal(wrongSite.status, 403);

  // Border stores its share and receives durable receipts over HTTP.
  for (const message of [seal, samples[0], samples[1], samples[2]]) {
    const response = await client('/v1/stations/border/messages', { method: 'POST', data: message, auth: border });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.ok(response.body.receipt?.receiptId);
  }
  const borderRetry = await client('/v1/stations/border/messages', {
    method: 'POST', data: samples[0], auth: border,
  });
  assert.equal(borderRetry.status, 200);
  assert.equal(borderRetry.body.disposition, 'duplicate');

  // A concurrent reception scope is granted to the rear station.
  const grant = await client(shipmentPath + '/legs/west/grants', {
    method: 'POST',
    data: { requestId: 'http-grant', site: 'arrival', seqFrom: 2, seqThrough: 4, includeSeal: true, note: '' },
    auth: border,
  });
  assert.equal(grant.status, 201, JSON.stringify(grant.body));
  for (const message of [seal, samples[2], samples[3], samples[4]]) {
    const response = await client('/v1/stations/arrival/messages', { method: 'POST', data: message, auth: hub });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.ok(response.body.receipt);
  }

  // Device-facing acknowledgment is open to digest holders and returns only receipts.
  const ack = await client('/v1/stations/arrival/ack', { method: 'POST', data: { requestId: 'http-ack', digests: allDigests } });
  assert.equal(ack.status, 200);
  assert.equal(ack.body.receipts.length, 4);
  assert.equal(ack.body.unconfirmed.length, 2);

  // Staff receipt paging uses rowid cursors.
  const pageOne = await client('/v1/stations/border/receipts?limit=2', { auth: border });
  assert.equal(pageOne.status, 200);
  assert.equal(pageOne.body.receipts.length, 2);
  assert.ok(pageOne.body.nextCursor !== null);
  const pageTwo = await client('/v1/stations/border/receipts?limit=2&after=' + pageOne.body.nextCursor, { auth: border });
  assert.equal(pageTwo.body.receipts.length, 2);
  assert.equal(pageTwo.body.nextCursor, null);
  const badCursor = await client('/v1/stations/border/receipts?after=-1', { auth: border });
  assert.equal(badCursor.status, 400);

  // Mid-route transfer history is readable and idempotent.
  const transfer = await client(shipmentPath + '/legs/west/transfers', {
    method: 'POST',
    data: {
      requestId: 'http-transfer', fromSite: 'border', toSite: 'arrival',
      seqFrom: 3, seqThrough: 4, includeSeal: false, note: 'http handover',
    },
    auth: border,
  });
  assert.equal(transfer.status, 201, JSON.stringify(transfer.body));
  const transferRetry = await client(shipmentPath + '/legs/west/transfers', {
    method: 'POST',
    data: {
      requestId: 'http-transfer', fromSite: 'border', toSite: 'arrival',
      seqFrom: 3, seqThrough: 4, includeSeal: false, note: 'http handover',
    },
    auth: border,
  });
  assert.equal(transferRetry.status, 200);
  assert.equal(transferRetry.body.replayed, true);
  const timeline = await client(shipmentPath + '/legs/west/transfers', { auth: origin });
  assert.equal(timeline.status, 200);
  assert.equal(timeline.body.transfers.length, 1);
  assert.ok(timeline.body.grants.length >= 2);

  // Center merge consolidates both station stores.
  const merge = await client(shipmentPath + '/legs/west/merge', { method: 'POST', auth: origin });
  assert.equal(merge.status, 200, JSON.stringify(merge.body));
  assert.equal(merge.body.conflict, null);
  assert.equal(merge.body.adopted.length, 6);
  assert.equal(merge.body.duplicates, 2);

  const reception = await client(shipmentPath + '/reception', { auth: origin });
  assert.equal(reception.status, 200);
  assert.equal(reception.body.shipmentId, SHIPMENT);
  assert.equal(reception.body.legs.length, 2);
  const westView = reception.body.legs.find((leg) => leg.legId === 'west');
  assert.deepEqual(westView.gaps, []);
  assert.equal(westView.stations.length, 2);

  // The border witness recorded after the merge is immediately applicable.
  const localReview = await client(shipmentPath + '/legs/west/local-review', {
    method: 'POST',
    data: { requestId: 'http-local-witness', sealDigest, decision: 'approve', note: 'http 见证' },
    auth: border,
  });
  assert.equal(localReview.status, 201, JSON.stringify(localReview.body));
  assert.equal(localReview.body.witness.sufficiency.sufficient, true);
  const list = await client(shipmentPath + '/legs/west/local-reviews', { auth: origin });
  assert.equal(list.status, 200);
  assert.equal(list.body.witnesses.length, 1);
  const witnessId = localReview.body.witness.id;
  const one = await client(shipmentPath + '/legs/west/local-reviews/' + witnessId, { auth: origin });
  assert.equal(one.status, 200);
  const adopt = await client(shipmentPath + '/legs/west/local-reviews/' + witnessId + '/adopt', {
    method: 'POST', auth: border,
  });
  assert.equal(adopt.status, 201, JSON.stringify(adopt.body));
  assert.equal(adopt.body.review.site, 'border');
  const missing = await client(shipmentPath + '/legs/west/local-reviews/lw-does-not-exist', { auth: origin });
  assert.equal(missing.status, 404);

  // The legacy single-station device endpoint stays available in parallel.
  const east = ctx.messages(ctx.east);
  const legacy = await client('/v1/messages', { method: 'POST', data: east.seal });
  assert.equal(legacy.status, 201, JSON.stringify(legacy.body));

  // Unauthenticated staff reads remain rejected.
  const denied = await client(shipmentPath + '/reception');
  assert.equal(denied.status, 401);
});
