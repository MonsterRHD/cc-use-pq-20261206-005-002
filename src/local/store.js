import { DatabaseSync } from 'node:sqlite';
import { Problem } from '../wire/fields.js';
import { SCHEMA, SCHEMA_VERSION } from './schema.js';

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
    if (version !== SCHEMA_VERSION) {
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
}
