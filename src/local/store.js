import { DatabaseSync } from 'node:sqlite';
import { Problem } from '../wire/fields.js';
import { SCHEMA, SCHEMA_V1_TO_V2, SCHEMA_VERSION } from './schema.js';

function busy(error) {
  return error?.code === 'ERR_SQLITE_ERROR' && (error.errcode & 255) === 5;
}

export class Ledger {
  #db;
  #prepared = new Map();

  constructor(path, fingerprint) {
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout = 1000; PRAGMA foreign_keys = ON');
      this.write(() => this.#bindRegistry(fingerprint));
      this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL');
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #bindRegistry(fingerprint) {
    const { user_version: version } = this.#db.prepare('PRAGMA user_version').get();
    if (version === 0) {
      const existing = this.#db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get();
      if (existing) {
        throw new Error('database is not an empty or recognized gateway ledger');
      }
      this.#db.exec(SCHEMA);
      this.#db.prepare('INSERT INTO gateway_registry(slot, fingerprint) VALUES (1, ?)').run(fingerprint);
      this.#db.exec('PRAGMA user_version = ' + SCHEMA_VERSION);
      return;
    }
    if (version === 1) {
      this.#db.exec(SCHEMA_V1_TO_V2);
      this.#db.exec('PRAGMA user_version = ' + SCHEMA_VERSION);
    } else if (version !== SCHEMA_VERSION) {
      throw new Error('gateway ledger version is unsupported: ' + version);
    }
    const stored = this.#db.prepare('SELECT fingerprint FROM gateway_registry WHERE slot = 1').get();
    if (stored?.fingerprint !== fingerprint) {
      throw new Error('registry differs from the configuration bound to this ledger');
    }
  }

  close() {
    this.#db.close();
    this.#prepared.clear();
  }

  #statement(sql) {
    let statement = this.#prepared.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#prepared.set(sql, statement);
    }
    return statement;
  }

  #transaction(begin, work) {
    let begun = false;
    try {
      this.#db.exec(begin);
      begun = true;
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (begun) {
        this.#db.exec('ROLLBACK');
      }
      if (busy(error)) {
        throw new Problem(503, 'ledger_busy', 'the ledger is busy; retry the same request');
      }
      throw error;
    }
  }

  write(work) {
    return this.#transaction('BEGIN IMMEDIATE', work);
  }

  read(work) {
    return this.#transaction('BEGIN', work);
  }

  evidenceByDigest(shipment, leg, digest) {
    return this.#statement(`
      SELECT digest, slot, category, received_at FROM evidence
      WHERE shipment = ? AND leg = ? AND digest = ?
    `).get(shipment, leg, digest);
  }

  canonicalAt(shipment, leg, slot) {
    return this.#statement(`
      SELECT digest, slot, received_at, wire FROM evidence
      WHERE shipment = ? AND leg = ? AND slot = ? AND category = 'canonical'
    `).get(shipment, leg, slot);
  }

  canonicalThrough(shipment, leg, fromSlot, throughSlot, limit = 4096) {
    return this.#statement(`
      SELECT digest, slot, received_at, wire FROM evidence
      WHERE shipment = ? AND leg = ? AND category = 'canonical' AND slot BETWEEN ? AND ?
      ORDER BY slot LIMIT ?
    `).all(shipment, leg, fromSlot, throughSlot, limit);
  }

  canonicalSummary(shipment, leg) {
    return this.#statement(`
      SELECT COUNT(*) AS count, MAX(slot) AS largest_slot FROM evidence
      WHERE shipment = ? AND leg = ? AND category = 'canonical' AND slot >= 0
    `).get(shipment, leg);
  }

  saveEvidence(envelope, slot, category, at) {
    const { statement, signature, digest } = envelope;
    this.#statement(`
      INSERT INTO evidence (shipment, leg, digest, slot, category, received_at, wire)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(statement.shipmentId, statement.legId, digest, slot, category, at, JSON.stringify({ statement, signature }));
  }

  quarantine(shipment, leg) {
    return this.#statement(`
      SELECT triggering_digest, code, recorded_at FROM quarantine WHERE shipment = ? AND leg = ?
    `).get(shipment, leg);
  }

  holdLeg(shipment, leg, digest, code, at) {
    this.#statement(`
      INSERT INTO quarantine(shipment, leg, triggering_digest, code, recorded_at) VALUES (?, ?, ?, ?, ?)
    `).run(shipment, leg, digest, code, at);
  }

  signedEvidence(shipment, leg, digest) {
    return this.#statement(`
      SELECT digest, slot, category, received_at, wire FROM evidence
      WHERE shipment = ? AND leg = ? AND digest = ?
    `).get(shipment, leg, digest);
  }

  review(shipment, leg) {
    return this.#statement('SELECT * FROM reviews WHERE shipment = ? AND leg = ?').get(shipment, leg);
  }

  saveReview(shipment, leg, review) {
    this.#statement(`
      INSERT INTO reviews(shipment, leg, request_id, operator, site, seal_digest, decision, note, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(shipment, leg, review.requestId, review.operator, review.site, review.sealDigest,
      review.decision, review.note, review.recordedAt);
    return this.review(shipment, leg);
  }

  activePermit(shipment) {
    return this.#statement("SELECT * FROM permits WHERE shipment = ? AND status = 'active'").get(shipment);
  }

  redeemedPermit(shipment) {
    return this.#statement("SELECT * FROM permits WHERE shipment = ? AND status = 'redeemed'").get(shipment);
  }

  permitByRequest(shipment, requestId) {
    return this.#statement('SELECT * FROM permits WHERE shipment = ? AND issue_request = ?').get(shipment, requestId);
  }

  permit(shipment, id) {
    return this.#statement('SELECT * FROM permits WHERE shipment = ? AND id = ?').get(shipment, id);
  }

  latestPermits(shipment, limit) {
    return this.#statement(`
      SELECT * FROM permits WHERE shipment = ? ORDER BY issued_at DESC, rowid DESC LIMIT ?
    `).all(shipment, limit);
  }

  savePermit(shipment, permit) {
    this.#statement(`
      INSERT INTO permits(id, shipment, issue_request, issued_by, destination, ttl_ms, issued_at, expires_at, proof, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
    `).run(permit.id, shipment, permit.requestId, permit.issuedBy, permit.destination, permit.ttlMs,
      permit.issuedAt, permit.expiresAt, JSON.stringify(permit.proof));
    return this.permit(shipment, permit.id);
  }

  finalizePermit(id, status, at) {
    const result = this.#statement(`
      UPDATE permits SET status = ?, finalized_at = ? WHERE id = ? AND status = 'active'
    `).run(status, at, id);
    if (result.changes !== 1) {
      throw new Error('cannot finalize a permit that no longer has an active state');
    }
  }

  redemption(id) {
    return this.#statement('SELECT * FROM redemptions WHERE permit = ?').get(id);
  }

  saveRedemption(id, requestId, operator, at) {
    this.#statement(`
      INSERT INTO redemptions(permit, request_id, operator, site, redeemed_at) VALUES (?, ?, ?, ?, ?)
    `).run(id, requestId, operator.id, operator.site, at);
    return this.redemption(id);
  }

  appendAudit(shipment, event, actor, at, facts) {
    this.#statement('INSERT INTO audit(shipment, event, actor, at, facts) VALUES (?, ?, ?, ?, ?)')
      .run(shipment, event, actor, at, JSON.stringify(facts));
  }

  auditAfter(shipment, cursor, limit) {
    return this.#statement(`
      SELECT id, event, actor, at, facts FROM audit WHERE shipment = ? AND id > ? ORDER BY id LIMIT ?
    `).all(shipment, cursor, limit);
  }

  // ---- Cross-station confirmation authority ---------------------------------

  saveGrant(grant) {
    this.#statement(`
      INSERT INTO confirmation_grants(
        id, shipment, leg, request_id, site, seq_from, seq_through, include_seal,
        effective_at, created_at, origin, transfer_id, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(grant.id, grant.shipment, grant.leg, grant.requestId, grant.site,
      grant.seqFrom, grant.seqThrough, grant.includeSeal ? 1 : 0,
      grant.effectiveAt, grant.createdAt, grant.origin, grant.transferId ?? null, grant.note ?? '');
    return this.grant(grant.id);
  }

  grant(id) {
    return this.#statement('SELECT * FROM confirmation_grants WHERE id = ?').get(id);
  }

  grantByRequest(shipment, leg, requestId) {
    return this.#statement(
      'SELECT * FROM confirmation_grants WHERE shipment = ? AND leg = ? AND request_id = ?'
    ).get(shipment, leg, requestId);
  }

  grantsForLeg(shipment, leg) {
    return this.#statement(`
      SELECT * FROM confirmation_grants WHERE shipment = ? AND leg = ?
      ORDER BY effective_at ASC, rowid ASC
    `).all(shipment, leg);
  }

  saveTransfer(transfer) {
    this.#statement(`
      INSERT INTO confirmation_transfers(
        id, shipment, leg, request_id, from_site, to_site, seq_from, seq_through,
        include_seal, effective_at, requested_by, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(transfer.id, transfer.shipment, transfer.leg, transfer.requestId,
      transfer.fromSite ?? null, transfer.toSite, transfer.seqFrom, transfer.seqThrough,
      transfer.includeSeal ? 1 : 0, transfer.effectiveAt, transfer.requestedBy,
      transfer.note ?? '', transfer.createdAt);
    return this.transfer(transfer.id);
  }

  transfer(id) {
    return this.#statement('SELECT * FROM confirmation_transfers WHERE id = ?').get(id);
  }

  transferByRequest(shipment, leg, requestId) {
    return this.#statement(
      'SELECT * FROM confirmation_transfers WHERE shipment = ? AND leg = ? AND request_id = ?'
    ).get(shipment, leg, requestId);
  }

  transfersForLeg(shipment, leg) {
    return this.#statement(`
      SELECT * FROM confirmation_transfers WHERE shipment = ? AND leg = ?
      ORDER BY effective_at ASC, rowid ASC
    `).all(shipment, leg);
  }

  // ---- Durable per-station reception -----------------------------------------

  saveStationMessage(row) {
    this.#statement(`
      INSERT INTO station_messages (shipment, leg, site, digest, slot, received_at, wire, receipt_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.shipment, row.leg, row.site, row.digest, row.slot, row.receivedAt,
      JSON.stringify({ statement: row.envelope.statement, signature: row.envelope.signature }),
      row.receiptId ?? null);
  }

  stationMessage(shipment, leg, site, digest) {
    return this.#statement(`
      SELECT shipment, leg, site, digest, slot, received_at, wire, receipt_id
      FROM station_messages WHERE shipment = ? AND leg = ? AND site = ? AND digest = ?
    `).get(shipment, leg, site, digest);
  }

  stationMessagesForSite(shipment, leg, site) {
    return this.#statement(`
      SELECT shipment, leg, site, digest, slot, received_at, wire, receipt_id
      FROM station_messages WHERE shipment = ? AND leg = ? AND site = ?
      ORDER BY received_at ASC, digest ASC
    `).all(shipment, leg, site);
  }

  stationMessagesForLeg(shipment, leg) {
    return this.#statement(`
      SELECT shipment, leg, site, digest, slot, received_at, wire, receipt_id
      FROM station_messages WHERE shipment = ? AND leg = ?
      ORDER BY received_at ASC, digest ASC
    `).all(shipment, leg);
  }

  stationSourcesForDigest(shipment, leg, digest) {
    return this.#statement(`
      SELECT site, received_at, receipt_id FROM station_messages
      WHERE shipment = ? AND leg = ? AND digest = ? ORDER BY received_at ASC, site ASC
    `).all(shipment, leg, digest);
  }

  attachStationReceipt(shipment, leg, site, digest, receiptId) {
    this.#statement(`
      UPDATE station_messages SET receipt_id = ?
      WHERE shipment = ? AND leg = ? AND site = ? AND digest = ?
    `).run(receiptId, shipment, leg, site, digest);
  }

  // ---- Cache-release receipts ------------------------------------------------

  saveReceipt(receipt) {
    this.#statement(`
      INSERT INTO station_receipts (
        receipt_id, shipment, leg, digest, site, slot, grant_id, scope_from, scope_through,
        seal_included, issued_at, receipt_digest)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(receipt.receiptId, receipt.shipment, receipt.leg, receipt.digest, receipt.site,
      receipt.slot, receipt.grantId ?? null, receipt.scopeFrom, receipt.scopeThrough,
      receipt.includeSeal ? 1 : 0, receipt.issuedAt, receipt.receiptDigest);
    return this.receiptById(receipt.receiptId);
  }

  receiptById(receiptId) {
    return this.#statement('SELECT * FROM station_receipts WHERE receipt_id = ?').get(receiptId);
  }

  receiptForSiteDigest(site, digest) {
    return this.#statement(
      'SELECT * FROM station_receipts WHERE site = ? AND digest = ?'
    ).get(site, digest);
  }

  receiptsForLeg(shipment, leg) {
    return this.#statement(`
      SELECT * FROM station_receipts WHERE shipment = ? AND leg = ?
      ORDER BY issued_at ASC, rowid ASC
    `).all(shipment, leg);
  }

  receiptsForSitePage(site, afterRowid, limit, legId = null) {
    if (legId) {
      return this.#statement(`
        SELECT rowid AS cursor, * FROM station_receipts
        WHERE site = ? AND rowid > ? AND leg = ? ORDER BY rowid ASC LIMIT ?
      `).all(site, afterRowid, legId, limit);
    }
    return this.#statement(`
      SELECT rowid AS cursor, * FROM station_receipts
      WHERE site = ? AND rowid > ? ORDER BY rowid ASC LIMIT ?
    `).all(site, afterRowid, limit);
  }

  receiptsForSiteDigests(site, digests) {
    if (!digests.length) return [];
    const placeholders = digests.map(() => '?').join(', ');
    return this.#statement(`
      SELECT * FROM station_receipts WHERE site = ? AND digest IN (${placeholders})
    `).all(site, ...digests);
  }

  // ---- Station-local disconnected witnesses ----------------------------------

  saveLocalWitness(witness) {
    this.#statement(`
      INSERT INTO station_witnesses (
        id, shipment, leg, request_id, operator, site, seal_digest, decision, note,
        recorded_at, snapshot, view_hash, adopted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(witness.id, witness.shipment, witness.leg, witness.requestId, witness.operator,
      witness.site, witness.sealDigest, witness.decision, witness.note, witness.recordedAt,
      JSON.stringify(witness.snapshot), witness.viewHash, witness.adoptedAt ?? null);
    return this.localWitness(witness.id);
  }

  localWitness(id) {
    return this.#statement('SELECT * FROM station_witnesses WHERE id = ?').get(id);
  }

  localWitnessByRequest(shipment, leg, requestId) {
    return this.#statement(
      'SELECT * FROM station_witnesses WHERE shipment = ? AND leg = ? AND request_id = ?'
    ).get(shipment, leg, requestId);
  }

  localWitnessesForLeg(shipment, leg) {
    return this.#statement(`
      SELECT * FROM station_witnesses WHERE shipment = ? AND leg = ?
      ORDER BY recorded_at ASC, rowid ASC
    `).all(shipment, leg);
  }

  markLocalWitnessAdopted(id, at) {
    this.#statement('UPDATE station_witnesses SET adopted_at = ? WHERE id = ?').run(at, id);
  }
}
