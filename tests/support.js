import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../src/gateway.js';
import { statementDigest } from '../src/wire/envelope.js';
import { ROUTE_EPOCH, SHIPMENT, syntheticRoute } from '../samples/route.js';

export function setup(t, options = {}) {
  const scenario = syntheticRoute();
  options.adjust?.(scenario.config);
  const folder = mkdtempSync(join(tmpdir(), 'evidence-gateway-'));
  let now = ROUTE_EPOCH + 400_000;
  const clock = () => now;
  const database = join(folder, 'ledger.sqlite');
  let gateway = createGateway({ config: scenario.config, database, clock });
  t.after(() => {
    gateway?.close();
    rmSync(folder, { recursive: true, force: true });
  });
  return {
    ...scenario,
    get gateway() { return gateway; },
    database,
    clock,
    advance: (ms) => { now += ms; },
    restart(config = scenario.config) {
      gateway?.close();
      gateway = undefined;
      gateway = createGateway({ config, database, clock });
    },
    west: scenario.config.shipments[0].legs[0],
    east: scenario.config.shipments[0].legs[1],
    inspect() { return gateway.status(scenario.auth['origin-desk'], SHIPMENT); },
    issue(requestId = 'issue_1', ttlMs = 6_000) {
      return gateway.issue(scenario.auth['origin-desk'], SHIPMENT, { requestId, ttlMs });
    },
    redeem(permit, requestId = 'redeem_1') {
      return gateway.redeem(scenario.auth['arrival-desk'], SHIPMENT, permit, { requestId });
    },
  };
}

export function witness(ctx, leg, seal, fields = {}) {
  return ctx.gateway.review(ctx.auth[leg.to + '-desk'], SHIPMENT, leg.id, {
    requestId: 'review_' + leg.id,
    sealDigest: statementDigest(seal.statement),
    decision: 'approve',
    note: '',
    ...fields,
  });
}

export function complete(ctx, leg, observations = ctx.messages(leg)) {
  for (const envelope of [observations.seal, ...observations.samples.toReversed()]) {
    assert.equal(ctx.gateway.ingest(envelope).disposition, 'accepted');
  }
  return observations.seal;
}

export function ready(ctx) {
  for (const leg of [ctx.west, ctx.east]) {
    witness(ctx, leg, complete(ctx, leg));
  }
  assert.equal(ctx.inspect().operationalState, 'eligible');
}

export function hasProblem(code, status, properties) {
  return (error) => {
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    if (properties !== undefined) {
      assert.deepEqual(error.properties, properties);
    }
    return true;
  };
}
