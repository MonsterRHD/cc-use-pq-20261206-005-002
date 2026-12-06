import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { manifestDigest, PROTOCOL, signingBytes, statementDigest } from '../src/wire/envelope.js';
import { sha256 } from '../src/wire/fields.js';

export const ROUTE_EPOCH = 1_790_000_000_000;
export const SHIPMENT = 'fruit-route';

export function syntheticRoute() {
  const keys = new Map([
    ['probe-a', generateKeyPairSync('ed25519')],
    ['probe-b', generateKeyPairSync('ed25519')],
  ]);
  const operators = [
    { id: 'origin-desk', site: 'origin', capabilities: ['issue', 'inspect'] },
    { id: 'border-desk', site: 'border', capabilities: ['witness', 'inspect', 'redeem'] },
    { id: 'arrival-desk', site: 'arrival', capabilities: ['witness', 'redeem', 'inspect'] },
    { id: 'relief-desk', site: 'arrival', capabilities: ['witness', 'redeem'] },
    { id: 'other-desk', site: 'other', capabilities: ['inspect', 'issue', 'redeem', 'witness'] },
  ];
  const auth = Object.fromEntries(operators.map(({ id }) => [id, 'Bearer ' + randomBytes(24).toString('base64url')]));
  const config = {
    version: 1,
    futureSkewMs: 60_000,
    maxPermitTtlMs: 600_000,
    sites: ['origin', 'border', 'arrival', 'other'],
    devices: [...keys].map(([id, { publicKey }]) => ({
      id,
      publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    })),
    operators: operators.map((operator) => ({ ...operator, tokenHash: sha256(auth[operator.id].slice(7)) })),
    shipments: [{
      id: SHIPMENT,
      policy: {
        minTemperatureMilliC: 12_000,
        maxTemperatureMilliC: 14_000,
        minHumidityMilliPct: 60_000,
        maxHumidityMilliPct: 95_000,
        maxGapMs: 60_000,
      },
      legs: [
        { id: 'west', deviceId: 'probe-a', from: 'origin', to: 'border', startsAt: ROUTE_EPOCH, endsAt: ROUTE_EPOCH + 150_000 },
        { id: 'east', deviceId: 'probe-b', from: 'border', to: 'arrival', startsAt: ROUTE_EPOCH + 150_000, endsAt: ROUTE_EPOCH + 300_000 },
      ],
    }],
  };

  function signed(statement, signer = statement.deviceId) {
    return {
      statement,
      signature: signBytes(signer, signingBytes(statement)),
    };
  }

  function sample(leg, seq, offset, options = {}) {
    return signed({
      protocol: PROTOCOL,
      shipmentId: options.shipmentId ?? SHIPMENT,
      legId: leg.id,
      deviceId: options.deviceId ?? leg.deviceId,
      capturedAt: leg.startsAt + offset,
      kind: 'sample',
      payload: {
        seq,
        temperatureMilliC: options.temperature ?? 13_000,
        humidityMilliPct: options.humidity ?? 80_000,
      },
    }, options.signer ?? options.deviceId ?? leg.deviceId);
  }

  function seal(leg, samples, options = {}) {
    return signed({
      protocol: PROTOCOL,
      shipmentId: options.shipmentId ?? SHIPMENT,
      legId: leg.id,
      deviceId: leg.deviceId,
      capturedAt: options.capturedAt ?? leg.endsAt,
      kind: 'seal',
      payload: {
        sampleCount: options.sampleCount ?? samples.length,
        manifest: options.manifest ?? manifestDigest(samples.map(({ statement }) => statementDigest(statement))),
      },
    });
  }

  function messages(leg) {
    const samples = [sample(leg, 0, 15_000), sample(leg, 1, 75_000), sample(leg, 2, 135_000)];
    return { samples, seal: seal(leg, samples) };
  }

  function signBytes(deviceId, bytes) {
    return sign(null, bytes, keys.get(deviceId).privateKey).toString('base64url');
  }

  return { config, auth, sample, seal, messages, signed, signBytes };
}
