import { createPublicKey } from 'node:crypto';
import {
  base64url, hexDigest, identifier, indexed, integer, list, malformed, Problem, record,
  selection, sha256, timestamp,
} from './fields.js';

const capabilities = ['witness', 'issue', 'redeem', 'inspect', 'confirm', 'transfer'];
const maxLegDurationMs = 31 * 24 * 60 * 60 * 1000;
const hour = 60 * 60 * 1000;

function policyFields(value) {
  record(value, [
    'minTemperatureMilliC', 'maxTemperatureMilliC',
    'minHumidityMilliPct', 'maxHumidityMilliPct', 'maxGapMs',
  ], 'policy');
  const policy = {
    minTemperatureMilliC: integer(value.minTemperatureMilliC, -100_000, 100_000, 'minTemperatureMilliC'),
    maxTemperatureMilliC: integer(value.maxTemperatureMilliC, -100_000, 100_000, 'maxTemperatureMilliC'),
    minHumidityMilliPct: integer(value.minHumidityMilliPct, 0, 100_000, 'minHumidityMilliPct'),
    maxHumidityMilliPct: integer(value.maxHumidityMilliPct, 0, 100_000, 'maxHumidityMilliPct'),
    maxGapMs: integer(value.maxGapMs, 1, maxLegDurationMs, 'maxGapMs'),
  };
  if (policy.minTemperatureMilliC > policy.maxTemperatureMilliC ||
      policy.minHumidityMilliPct > policy.maxHumidityMilliPct) {
    malformed('policy bounds are reversed');
  }
  return policy;
}

function deviceFields(value) {
  record(value, ['id', 'publicKey'], 'device');
  const id = identifier(value.id, 'device.id');
  const keyBytes = base64url(value.publicKey, 44, 'device.publicKey');
  let key;
  try {
    key = createPublicKey({ key: keyBytes, format: 'der', type: 'spki' });
  } catch {
    malformed('device.publicKey must contain an Ed25519 SPKI key');
  }
  if (key.asymmetricKeyType !== 'ed25519' || !key.export({ format: 'der', type: 'spki' }).equals(keyBytes)) {
    malformed('device.publicKey must contain canonical Ed25519 SPKI');
  }
  return { id, publicKey: value.publicKey, key };
}

function operatorFields(value, sites) {
  record(value, ['id', 'site', 'capabilities', 'tokenHash'], 'operator');
  const id = identifier(value.id, 'operator.id');
  const site = identifier(value.site, 'operator.site');
  if (!sites.has(site)) {
    malformed('operator site is not registered: ' + site);
  }
  const claims = list(value.capabilities, 1, capabilities.length, 'operator.capabilities')
    .map((capability) => selection(capability, capabilities, 'capability'));
  if (new Set(claims).size !== claims.length) {
    malformed('operator has duplicate capabilities: ' + id);
  }
  return {
    id,
    site,
    capabilities: claims.sort(),
    tokenHash: hexDigest(value.tokenHash, 'operator.tokenHash'),
  };
}

function legFields(value, devices, sites) {
  record(value, ['id', 'deviceId', 'from', 'to', 'startsAt', 'endsAt'], 'leg');
  const leg = {
    id: identifier(value.id, 'leg.id'),
    deviceId: identifier(value.deviceId, 'leg.deviceId'),
    from: identifier(value.from, 'leg.from'),
    to: identifier(value.to, 'leg.to'),
    startsAt: timestamp(value.startsAt, 'leg.startsAt'),
    endsAt: timestamp(value.endsAt, 'leg.endsAt'),
  };
  if (!devices.has(leg.deviceId)) {
    malformed('leg refers to an unregistered device: ' + leg.id);
  }
  if (!sites.has(leg.from) || !sites.has(leg.to) || leg.from === leg.to) {
    malformed('leg must connect two distinct registered sites: ' + leg.id);
  }
  if (leg.endsAt <= leg.startsAt || leg.endsAt - leg.startsAt > maxLegDurationMs) {
    malformed('leg observation window must be positive and at most 31 days: ' + leg.id);
  }
  return leg;
}

function shipmentFields(value, devices, sites) {
  record(value, ['id', 'policy', 'legs'], 'shipment');
  const id = identifier(value.id, 'shipment.id');
  const policy = policyFields(value.policy);
  const legs = list(value.legs, 1, 32, 'shipment.legs').map((leg) => legFields(leg, devices, sites));
  for (let index = 1; index < legs.length; index++) {
    const previous = legs[index - 1];
    const current = legs[index];
    if (current.from !== previous.to || current.startsAt !== previous.endsAt) {
      malformed('legs must form a continuous route and observation window: ' + id);
    }
  }
  const legsById = indexed(legs, (leg) => leg.id, 'shipment legs');
  return {
    id,
    policy,
    legs,
    legsById,
    origin: legs[0].from,
    destination: legs.at(-1).to,
    sites: new Set([legs[0].from, ...legs.map((leg) => leg.to)]),
  };
}

function byId(items) {
  return [...items].sort((left, right) => left.id < right.id ? -1 : Number(left.id !== right.id));
}

export function readRegistry(config) {
  record(config, ['version', 'futureSkewMs', 'maxPermitTtlMs', 'sites', 'devices', 'operators', 'shipments'], 'registry');
  integer(config.version, 1, 1, 'registry.version');
  const futureSkewMs = integer(config.futureSkewMs, 0, hour, 'futureSkewMs');
  const maxPermitTtlMs = integer(config.maxPermitTtlMs, 1_000, 72 * hour, 'maxPermitTtlMs');
  const siteNames = list(config.sites, 2, 256, 'sites').map((site) => identifier(site, 'site'));
  const sites = new Set(indexed(siteNames, (site) => site, 'sites').keys());
  const deviceList = list(config.devices, 1, 4096, 'devices').map(deviceFields);
  const devices = indexed(deviceList, (device) => device.id, 'devices');
  indexed(deviceList, (device) => device.publicKey, 'device public keys');
  const operatorList = list(config.operators, 1, 1024, 'operators').map((value) => operatorFields(value, sites));
  indexed(operatorList, (operator) => operator.id, 'operators');
  const operators = indexed(operatorList, (operator) => operator.tokenHash, 'operator token hashes');
  const shipmentList = list(config.shipments, 1, 4096, 'shipments')
    .map((value) => shipmentFields(value, devices, sites));
  const shipments = indexed(shipmentList, (shipment) => shipment.id, 'shipments');
  for (const shipment of shipmentList) {
    const requires = new Map([[shipment.origin, new Set(['issue'])]]);
    for (const leg of shipment.legs) {
      const required = requires.get(leg.to) ?? new Set();
      required.add('witness');
      requires.set(leg.to, required);
    }
    requires.get(shipment.destination).add('redeem');
    for (const [site, required] of requires) {
      for (const capability of required) {
        if (!operatorList.some((operator) => operator.site === site && operator.capabilities.includes(capability))) {
          malformed('shipment route lacks a ' + capability + ' operator at ' + site);
        }
      }
    }
  }
  const fingerprint = sha256(JSON.stringify({
    version: config.version,
    futureSkewMs,
    maxPermitTtlMs,
    sites: [...sites].sort(),
    devices: byId(deviceList).map(({ id, publicKey }) => ({ id, publicKey })),
    operators: byId(operatorList),
    shipments: byId(shipmentList).map(({ id, policy, legs }) => ({ id, policy, legs })),
  }));
  return { futureSkewMs, maxPermitTtlMs, sites, devices, operators, shipments, fingerprint };
}

export function authenticateOperator(registry, header) {
  const match = typeof header === 'string' && /^Bearer ([A-Za-z0-9_-]{32,128})$/i.exec(header);
  const operator = match ? registry.operators.get(sha256(match[1])) : undefined;
  if (!operator) {
    throw new Problem(401, 'operator_auth_required', 'a valid operator credential is required');
  }
  return operator;
}

export function requireCapability(operator, capability, sites) {
  if (!operator.capabilities.includes(capability) || !sites.has(operator.site)) {
    throw new Problem(403, 'operator_scope_denied', 'the operator lacks the required capability at this site');
  }
}
