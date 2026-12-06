export const SCHEMA_VERSION = 2;

const CROSS_SCHEMA = `
CREATE TABLE confirmation_grants (
  id TEXT PRIMARY KEY,
  shipment TEXT NOT NULL,
  leg TEXT NOT NULL,
  request_id TEXT NOT NULL,
  site TEXT NOT NULL,
  seq_from INTEGER NOT NULL CHECK (seq_from >= 0 AND seq_from <= 4095),
  seq_through INTEGER NOT NULL CHECK (seq_through >= 0 AND seq_through <= 4095),
  include_seal INTEGER NOT NULL CHECK (include_seal IN (0, 1)),
  effective_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('grant', 'transfer')),
  transfer_id TEXT,
  note TEXT NOT NULL DEFAULT '',
  UNIQUE (shipment, leg, request_id)
) STRICT;

CREATE INDEX confirmation_grants_leg ON confirmation_grants (shipment, leg, effective_at);

CREATE TABLE confirmation_transfers (
  id TEXT PRIMARY KEY,
  shipment TEXT NOT NULL,
  leg TEXT NOT NULL,
  request_id TEXT NOT NULL,
  from_site TEXT,
  to_site TEXT NOT NULL,
  seq_from INTEGER NOT NULL CHECK (seq_from >= 0 AND seq_from <= 4095),
  seq_through INTEGER NOT NULL CHECK (seq_through >= 0 AND seq_through <= 4095),
  include_seal INTEGER NOT NULL CHECK (include_seal IN (0, 1)),
  effective_at INTEGER NOT NULL,
  requested_by TEXT NOT NULL,
  note TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (shipment, leg, request_id)
) STRICT;

CREATE INDEX confirmation_transfers_leg ON confirmation_transfers (shipment, leg, effective_at);

CREATE TABLE station_messages (
  shipment TEXT NOT NULL,
  leg TEXT NOT NULL,
  site TEXT NOT NULL,
  digest TEXT NOT NULL,
  slot INTEGER NOT NULL CHECK (slot >= -1),
  received_at INTEGER NOT NULL,
  wire TEXT NOT NULL CHECK (json_valid(wire)),
  receipt_id TEXT,
  PRIMARY KEY (shipment, leg, site, digest)
) STRICT, WITHOUT ROWID;

CREATE INDEX station_messages_leg_site ON station_messages (shipment, leg, site, received_at);
CREATE INDEX station_messages_digest ON station_messages (shipment, leg, digest);

CREATE TABLE station_receipts (
  receipt_id TEXT PRIMARY KEY,
  shipment TEXT NOT NULL,
  leg TEXT NOT NULL,
  digest TEXT NOT NULL,
  site TEXT NOT NULL,
  slot INTEGER NOT NULL CHECK (slot >= -1),
  grant_id TEXT,
  scope_from INTEGER NOT NULL,
  scope_through INTEGER NOT NULL,
  seal_included INTEGER NOT NULL CHECK (seal_included IN (0, 1)),
  issued_at INTEGER NOT NULL,
  receipt_digest TEXT NOT NULL,
  UNIQUE (shipment, leg, site, digest)
) STRICT;

CREATE INDEX station_receipts_site ON station_receipts (site, issued_at);
CREATE INDEX station_receipts_leg ON station_receipts (shipment, leg);

CREATE TABLE station_witnesses (
  id TEXT PRIMARY KEY,
  shipment TEXT NOT NULL,
  leg TEXT NOT NULL,
  request_id TEXT NOT NULL,
  operator TEXT NOT NULL,
  site TEXT NOT NULL,
  seal_digest TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'hold')),
  note TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  view_hash TEXT NOT NULL,
  adopted_at INTEGER,
  UNIQUE (shipment, leg, request_id)
) STRICT;

CREATE INDEX station_witnesses_leg ON station_witnesses (shipment, leg, recorded_at);
`;

export const SCHEMA = `
CREATE TABLE gateway_registry (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  fingerprint TEXT NOT NULL
) STRICT;

CREATE TABLE evidence (
  shipment TEXT NOT NULL,
  leg TEXT NOT NULL,
  digest TEXT NOT NULL,
  slot INTEGER NOT NULL CHECK (slot >= -1),
  category TEXT NOT NULL CHECK (category IN ('canonical', 'contradiction')),
  received_at INTEGER NOT NULL,
  wire TEXT NOT NULL CHECK (json_valid(wire)),
  PRIMARY KEY (shipment, leg, digest)
) STRICT, WITHOUT ROWID;

CREATE UNIQUE INDEX evidence_canonical_slot ON evidence (shipment, leg, slot)
WHERE category = 'canonical';

CREATE TABLE quarantine (
  shipment TEXT NOT NULL,
  leg TEXT NOT NULL,
  triggering_digest TEXT NOT NULL,
  code TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (shipment, leg),
  FOREIGN KEY (shipment, leg, triggering_digest) REFERENCES evidence (shipment, leg, digest)
) STRICT, WITHOUT ROWID;

CREATE TABLE reviews (
  shipment TEXT NOT NULL,
  leg TEXT NOT NULL,
  request_id TEXT NOT NULL,
  operator TEXT NOT NULL,
  site TEXT NOT NULL,
  seal_digest TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'hold')),
  note TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (shipment, leg),
  FOREIGN KEY (shipment, leg, seal_digest) REFERENCES evidence (shipment, leg, digest)
) STRICT, WITHOUT ROWID;

CREATE TABLE permits (
  id TEXT PRIMARY KEY,
  shipment TEXT NOT NULL,
  issue_request TEXT NOT NULL,
  issued_by TEXT NOT NULL,
  destination TEXT NOT NULL,
  ttl_ms INTEGER NOT NULL CHECK (ttl_ms > 0),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
  proof TEXT NOT NULL CHECK (json_valid(proof)),
  status TEXT NOT NULL CHECK (status IN ('active', 'redeemed', 'expired', 'revoked')),
  finalized_at INTEGER,
  CONSTRAINT complete_state CHECK ((status = 'active') = (finalized_at IS NULL)),
  UNIQUE (shipment, issue_request)
) STRICT;

CREATE UNIQUE INDEX shipment_single_active_permit ON permits (shipment) WHERE status = 'active';
CREATE UNIQUE INDEX shipment_single_redemption ON permits (shipment) WHERE status = 'redeemed';
CREATE INDEX shipment_permit_history ON permits (shipment, issued_at, id);

CREATE TABLE redemptions (
  permit TEXT PRIMARY KEY REFERENCES permits(id),
  request_id TEXT NOT NULL,
  operator TEXT NOT NULL,
  site TEXT NOT NULL,
  redeemed_at INTEGER NOT NULL
) STRICT;

CREATE TABLE audit (
  id INTEGER PRIMARY KEY,
  shipment TEXT NOT NULL,
  event TEXT NOT NULL,
  actor TEXT NOT NULL,
  at INTEGER NOT NULL,
  facts TEXT NOT NULL CHECK (json_valid(facts))
) STRICT;

CREATE INDEX shipment_audit_order ON audit (shipment, id);

${CROSS_SCHEMA}
`;

// Additive migration for ledgers created by schema version 1.
export const SCHEMA_V1_TO_V2 = CROSS_SCHEMA;
