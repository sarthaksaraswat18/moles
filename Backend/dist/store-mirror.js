"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.initializeLedgerMirror = initializeLedgerMirror;
exports.closeLedgerMirror = closeLedgerMirror;
const path_1 = require("path");
const fs_1 = require("fs");
const store_1 = require("./store");
const tursoUrl = process.env.TURSO_DATABASE_URL?.trim();
const tursoAuthToken = process.env.TURSO_AUTH_TOKEN?.trim();
let mirrorDb = null;
let pushQueue = Promise.resolve();
async function pushLedgerSnapshot() {
    if (!mirrorDb)
        return;
    const snapshotPath = (0, path_1.resolve)('/tmp/moles-turso-ledger-snapshot.json');
    (0, store_1.exportLedgerSnapshot)(snapshotPath);
    const snapshot = (0, fs_1.readFileSync)(snapshotPath, 'utf8');
    const statement = await mirrorDb.prepare(`
    INSERT INTO moles_ledger_snapshot (id, data_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at
  `);
    await statement.run('main', snapshot, new Date().toISOString());
    await mirrorDb.push();
}
async function initializeLedgerMirror() {
    if (!tursoUrl || !tursoAuthToken) {
        return 'ephemeral';
    }
    const { connect } = await import('@tursodatabase/sync');
    const connectedDb = await connect({
        path: '/tmp/moles-turso-ledger.db',
        url: tursoUrl,
        authToken: tursoAuthToken,
    });
    mirrorDb = connectedDb;
    const db = connectedDb;
    await db.connect();
    await db.pull();
    await db.exec(`
    CREATE TABLE IF NOT EXISTS moles_ledger_snapshot (
      id TEXT PRIMARY KEY,
      data_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
    const statement = await db.prepare('SELECT data_json FROM moles_ledger_snapshot WHERE id = ?');
    const row = await statement.get('main');
    if (row?.data_json && typeof row.data_json === 'string') {
        (0, store_1.restoreLedgerSnapshot)(row.data_json);
    }
    else {
        await pushLedgerSnapshot();
    }
    (0, store_1.setLedgerMirrorPush)(() => {
        pushQueue = pushQueue
            .catch(() => undefined)
            .then(pushLedgerSnapshot)
            .catch((error) => {
            console.warn('Unable to sync ledger snapshot to Turso:', error instanceof Error ? error.message : error);
        });
        return pushQueue;
    });
    return 'turso';
}
async function closeLedgerMirror() {
    if (!mirrorDb)
        return;
    await mirrorDb.push();
    await mirrorDb.close();
    mirrorDb = null;
}
