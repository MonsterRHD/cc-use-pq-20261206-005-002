import { createHash, verify } from 'node:crypto';
import {
  base64url, hexDigest, identifier, integer, Problem, record, selection, sha256, timestamp,
} from './fields.js';

export const PROTOCOL = 'coldchain.evidence.v1';
export const MAX_SAMPLES = 4096;
const SIGNING_PREFIX = 'coldchain-gateway:signed-envelope:v1\n';
const MANIFEST_PREFIX = 'coldchain-gateway:leg-manifest:v1\n';

function sampleFields(value) {
  record(value, ['seq', 'temperatureMilliC', 'humidityMilliPct'], 'sample payload');
  return {
    seq: integer(value.seq, 0, MAX_SAMPLES - 1, 'seq'),
    temperatureMilliC: integer(value.temperatureMilliC, -100_000, 100_000, 'temperatureMilliC'),
    humidityMilliPct: integer(value.humidityMilliPct, 0, 100_000, 'humidityMilliPct'),
  };
}

function sealFields(value) {
  record(value, ['sampleCount', 'manifest'], 'seal payload');
  return {
    sampleCount: integer(value.sampleCount, 1, MAX_SAMPLES, 'sampleCount'),
    manifest: hexDigest(value.manifest, 'manifest'),
  };
}

export function normalizeStatement(value) {
  record(value, ['protocol', 'shipmentId', 'legId', 'deviceId', 'kind', 'capturedAt', 'payload'], 'statement');
  const kind = selection(value.kind, ['sample', 'seal'], 'kind');
  return {
    protocol: selection(value.protocol, [PROTOCOL], 'protocol'),
    shipmentId: identifier(value.shipmentId, 'shipmentId'),
    legId: identifier(value.legId, 'legId'),
    deviceId: identifier(value.deviceId, 'deviceId'),
    kind,
    capturedAt: timestamp(value.capturedAt, 'capturedAt'),
    payload: kind === 'sample' ? sampleFields(value.payload) : sealFields(value.payload),
  };
}

function statementBytes(statement) {
  return Buffer.from(SIGNING_PREFIX + JSON.stringify(statement), 'utf8');
}

export function signingBytes(statement) {
  return statementBytes(normalizeStatement(statement));
}

export function statementDigest(statement) {
  return sha256(signingBytes(statement));
}

export function manifestDigest(sampleHashes) {
  const hash = createHash('sha256').update(MANIFEST_PREFIX);
  for (const sampleHash of sampleHashes) {
    hash.update(hexDigest(sampleHash, 'sample hash') + '\n');
  }
  return hash.digest('hex');
}

export function parseEnvelope(value) {
  record(value, ['statement', 'signature'], 'envelope');
  const statement = normalizeStatement(value.statement);
  const signatureBytes = base64url(value.signature, 64, 'signature');
  const bytes = statementBytes(statement);
  return {
    statement,
    signature: value.signature,
    signatureBytes,
    bytes,
    digest: sha256(bytes),
  };
}

export function authorizeEnvelope(registry, envelope, now) {
  const { statement, bytes, signatureBytes } = envelope;
  const device = registry.devices.get(statement.deviceId);
  if (!device || !verify(null, bytes, device.key, signatureBytes)) {
    throw new Problem(401, 'unverified_device', 'the device signature could not be verified');
  }
  const shipment = registry.shipments.get(statement.shipmentId);
  const leg = shipment?.legsById.get(statement.legId);
  if (!leg || leg.deviceId !== device.id) {
    throw new Problem(403, 'outside_device_scope', 'the device is not assigned to this shipment leg');
  }
  if (statement.capturedAt > now + registry.futureSkewMs) {
    throw new Problem(422, 'future_statement', 'capturedAt exceeds the allowed future clock skew');
  }
  if (statement.kind === 'sample') {
    if (statement.capturedAt < leg.startsAt || statement.capturedAt > leg.endsAt) {
      throw new Problem(422, 'outside_observation_window', 'the sample is outside the leg observation window');
    }
  } else if (statement.capturedAt < leg.endsAt) {
    throw new Problem(422, 'premature_seal', 'the seal was signed before the leg ended');
  }
  return { shipment, leg };
}
