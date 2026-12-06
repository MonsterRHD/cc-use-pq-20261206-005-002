export const SCHEMA_VERSION = 1;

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
`;
