"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.setLedgerMirrorPush = setLedgerMirrorPush;
exports.scheduleLedgerMirrorPush = scheduleLedgerMirrorPush;
exports.flushLedgerMirror = flushLedgerMirror;
exports.restoreLedgerSnapshot = restoreLedgerSnapshot;
exports.getOrCreateWallet = getOrCreateWallet;
exports.exportLedgerSnapshot = exportLedgerSnapshot;
exports.closeStore = closeStore;
exports.syncWalletContext = syncWalletContext;
exports.bindWalletLightningAddress = bindWalletLightningAddress;
exports.setWalletHold = setWalletHold;
exports.setPendingWithdrawal = setPendingWithdrawal;
exports.hasProcessedInvoice = hasProcessedInvoice;
exports.creditProcessedTopUp = creditProcessedTopUp;
exports.updateWalletBalance = updateWalletBalance;
exports.placeBet = placeBet;
exports.rollbackFailedWithdrawal = rollbackFailedWithdrawal;
exports.settleRoundLoss = settleRoundLoss;
exports.settleRoundPayout = settleRoundPayout;
exports.saveRound = saveRound;
exports.createRoundId = createRoundId;
exports.createTransactionId = createTransactionId;
exports.getRound = getRound;
exports.getLatestActiveRound = getLatestActiveRound;
exports.listTransactions = listTransactions;
exports.appendAuditEvent = appendAuditEvent;
exports.getAccountAudit = getAccountAudit;
exports.findAccountsByLightningAddress = findAccountsByLightningAddress;
exports.appendTransaction = appendTransaction;
exports.updateTransactionStatus = updateTransactionStatus;
exports.listHistory = listHistory;
exports.appendHistory = appendHistory;
const fs_1 = require("fs");
const path_1 = require("path");
const crypto_1 = require("crypto");
const node_sqlite_1 = require("node:sqlite");
let ledgerMirrorPush = null;
function setLedgerMirrorPush(push) {
    ledgerMirrorPush = push;
}
function scheduleLedgerMirrorPush() {
    if (!ledgerMirrorPush)
        return;
    void ledgerMirrorPush().catch((error) => {
        console.warn('Ledger mirror sync failed:', error instanceof Error ? error.message : error);
    });
}
async function flushLedgerMirror() {
    if (ledgerMirrorPush) {
        await ledgerMirrorPush();
    }
}
const configuredDatabasePath = process.env.LEDGER_DB_PATH?.trim();
const isRender = process.env.RENDER === 'true';
const databasePath = configuredDatabasePath
    ? (0, path_1.resolve)(configuredDatabasePath)
    : isRender
        ? '/tmp/moles-data/ledger.db'
        : (0, path_1.resolve)(__dirname, '..', 'data', 'ledger.db');
const legacyLedgerPath = process.env.LEDGER_FILE_PATH?.trim()
    ? (0, path_1.resolve)(process.env.LEDGER_FILE_PATH)
    : (0, path_1.resolve)(__dirname, '..', 'data', 'ledger.json');
(0, fs_1.mkdirSync)((0, path_1.dirname)(databasePath), { recursive: true });
const database = new node_sqlite_1.DatabaseSync(databasePath);
database.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS wallets (
    account_id TEXT PRIMARY KEY,
    lightning_address TEXT,
    balance INTEGER NOT NULL DEFAULT 0,
    hold_sats INTEGER NOT NULL DEFAULT 0,
    pending_withdrawal_json TEXT,
    last_known_speed_balance_sats REAL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS rounds (
    id TEXT PRIMARY KEY,
    player_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    stage TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    data_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS rounds_account_stage_idx ON rounds(account_id, stage, updated_at DESC);
  CREATE TABLE IF NOT EXISTS history (
    id TEXT PRIMARY KEY,
    player_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    data_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS history_account_created_idx ON history(account_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS transactions (
    id TEXT PRIMARY KEY,
    player_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    external_id TEXT,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    data_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS transactions_account_created_idx ON transactions(account_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS transactions_external_kind_idx ON transactions(external_id, kind);
  CREATE TABLE IF NOT EXISTS processed_invoices (
    invoice_id TEXT PRIMARY KEY,
    purpose TEXT NOT NULL,
    wallet_id TEXT,
    amount_sats INTEGER NOT NULL,
    processed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS audit_events (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    source TEXT NOT NULL,
    reference_id TEXT,
    created_at TEXT NOT NULL,
    data_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS audit_events_account_created_idx ON audit_events(account_id, created_at DESC);
`);
function normalizeLightningAddress(lightningAddress) {
    const value = String(lightningAddress ?? '').trim().toLowerCase();
    if (!value)
        return null;
    return value.includes('@') ? value : `${value}@speed.app`;
}
function parseJson(value) {
    return JSON.parse(value);
}
function getWalletRow(accountId) {
    return database.prepare('SELECT * FROM wallets WHERE account_id = ?').get(accountId);
}
function toWallet(row) {
    return {
        playerId: String(row.account_id),
        accountId: String(row.account_id),
        lightningAddress: row.lightning_address ?? null,
        balance: Number(row.balance) || 0,
        holdSats: Math.max(0, Math.floor(Number(row.hold_sats) || 0)),
        pendingWithdrawal: row.pending_withdrawal_json
            ? parseJson(String(row.pending_withdrawal_json))
            : null,
        lastKnownSpeedBalanceSats: row.last_known_speed_balance_sats == null ? null : Number(row.last_known_speed_balance_sats),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
    };
}
function ensureWallet(accountId, lightningAddress) {
    const normalized = normalizeLightningAddress(lightningAddress);
    const existingRow = getWalletRow(accountId);
    if (existingRow) {
        const wallet = toWallet(existingRow);
        if (normalized && wallet.lightningAddress && wallet.lightningAddress !== normalized) {
            throw new Error('This wallet is bound to a different lightning address.');
        }
        if (normalized && !wallet.lightningAddress) {
            const updatedAt = new Date().toISOString();
            database.prepare('UPDATE wallets SET lightning_address = ?, updated_at = ? WHERE account_id = ?')
                .run(normalized, updatedAt, accountId);
            return toWallet(getWalletRow(accountId));
        }
        return wallet;
    }
    const now = new Date().toISOString();
    database.prepare(`
    INSERT INTO wallets (account_id, lightning_address, balance, hold_sats, pending_withdrawal_json, last_known_speed_balance_sats, created_at, updated_at)
    VALUES (?, ?, 0, 0, NULL, NULL, ?, ?)
  `).run(accountId, normalized, now, now);
    return toWallet(getWalletRow(accountId));
}
function importLegacyLedgerIfNeeded() {
    const row = database.prepare('SELECT COUNT(*) AS count FROM wallets').get();
    if (Number(row?.count ?? 0) > 0 || !(0, fs_1.existsSync)(legacyLedgerPath))
        return;
    let ledger;
    try {
        ledger = parseJson((0, fs_1.readFileSync)(legacyLedgerPath, 'utf8'));
    }
    catch (error) {
        console.warn(`Unable to import legacy ledger from ${legacyLedgerPath}.`, error);
        return;
    }
    database.exec('BEGIN');
    try {
        for (const [accountId, wallet] of Object.entries(ledger.wallets ?? {})) {
            database.prepare(`
        INSERT OR IGNORE INTO wallets (account_id, lightning_address, balance, hold_sats, pending_withdrawal_json, last_known_speed_balance_sats, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(accountId, normalizeLightningAddress(wallet.lightningAddress), Math.max(0, Math.floor(Number(wallet.balance) || 0)), Math.max(0, Math.floor(Number(wallet.holdSats) || 0)), wallet.pendingWithdrawal ? JSON.stringify(wallet.pendingWithdrawal) : null, wallet.lastKnownSpeedBalanceSats, wallet.createdAt, wallet.updatedAt);
        }
        for (const round of Object.values(ledger.rounds ?? {})) {
            database.prepare(`INSERT OR IGNORE INTO rounds (id, player_id, account_id, stage, created_at, updated_at, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)`)
                .run(round.id, round.playerId, round.accountId, round.stage, round.createdAt, round.updatedAt, JSON.stringify(round));
        }
        for (const entry of ledger.history ?? []) {
            database.prepare(`INSERT OR IGNORE INTO history (id, player_id, account_id, created_at, data_json) VALUES (?, ?, ?, ?, ?)`)
                .run(entry.id, entry.playerId, entry.accountId, entry.createdAt, JSON.stringify(entry));
        }
        for (const entry of ledger.transactions ?? []) {
            database.prepare(`INSERT OR IGNORE INTO transactions (id, player_id, account_id, external_id, kind, status, created_at, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(entry.id, entry.playerId, entry.accountId, entry.externalId, entry.kind, entry.status, entry.createdAt, JSON.stringify(entry));
        }
        for (const event of ledger.auditEvents ?? []) {
            database.prepare('INSERT OR IGNORE INTO audit_events (id, account_id, event_type, source, reference_id, created_at, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
                .run(event.id, event.accountId, event.eventType, event.source, event.referenceId, event.createdAt, JSON.stringify(event));
        }
        for (const [invoiceId, entry] of Object.entries(ledger.processedInvoices ?? {})) {
            database.prepare(`INSERT OR IGNORE INTO processed_invoices (invoice_id, purpose, wallet_id, amount_sats, processed_at) VALUES (?, ?, ?, ?, ?)`)
                .run(invoiceId, entry.purpose, entry.walletId, entry.amountSats, entry.processedAt);
        }
        database.exec('COMMIT');
        console.log(`Imported legacy ledger into SQLite at ${databasePath}.`);
    }
    catch (error) {
        database.exec('ROLLBACK');
        throw error;
    }
}
importLegacyLedgerIfNeeded();
function restoreLedgerSnapshot(json) {
    let ledger;
    try {
        ledger = parseJson(json);
    }
    catch (error) {
        console.warn('Unable to restore Turso ledger snapshot:', error instanceof Error ? error.message : error);
        return;
    }
    database.exec('BEGIN IMMEDIATE');
    try {
        database.exec('DELETE FROM audit_events; DELETE FROM processed_invoices; DELETE FROM transactions; DELETE FROM history; DELETE FROM rounds; DELETE FROM wallets;');
        for (const [accountId, wallet] of Object.entries(ledger.wallets ?? {})) {
            database.prepare(`
        INSERT INTO wallets (account_id, lightning_address, balance, hold_sats, pending_withdrawal_json, last_known_speed_balance_sats, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(accountId, normalizeLightningAddress(wallet.lightningAddress), Math.max(0, Math.floor(Number(wallet.balance) || 0)), Math.max(0, Math.floor(Number(wallet.holdSats) || 0)), wallet.pendingWithdrawal ? JSON.stringify(wallet.pendingWithdrawal) : null, wallet.lastKnownSpeedBalanceSats, wallet.createdAt, wallet.updatedAt);
        }
        for (const round of Object.values(ledger.rounds ?? {})) {
            database.prepare('INSERT INTO rounds (id, player_id, account_id, stage, created_at, updated_at, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
                .run(round.id, round.playerId, round.accountId, round.stage, round.createdAt, round.updatedAt, JSON.stringify(round));
        }
        for (const entry of ledger.history ?? []) {
            database.prepare('INSERT INTO history (id, player_id, account_id, created_at, data_json) VALUES (?, ?, ?, ?, ?)')
                .run(entry.id, entry.playerId, entry.accountId, entry.createdAt, JSON.stringify(entry));
        }
        for (const entry of ledger.transactions ?? []) {
            database.prepare('INSERT INTO transactions (id, player_id, account_id, external_id, kind, status, created_at, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
                .run(entry.id, entry.playerId, entry.accountId, entry.externalId, entry.kind, entry.status, entry.createdAt, JSON.stringify(entry));
        }
        for (const event of ledger.auditEvents ?? []) {
            database.prepare('INSERT INTO audit_events (id, account_id, event_type, source, reference_id, created_at, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
                .run(event.id, event.accountId, event.eventType, event.source, event.referenceId, event.createdAt, JSON.stringify(event));
        }
        for (const [invoiceId, entry] of Object.entries(ledger.processedInvoices ?? {})) {
            database.prepare('INSERT INTO processed_invoices (invoice_id, purpose, wallet_id, amount_sats, processed_at) VALUES (?, ?, ?, ?, ?)')
                .run(invoiceId, entry.purpose, entry.walletId, entry.amountSats, entry.processedAt);
        }
        database.exec('COMMIT');
    }
    catch (error) {
        database.exec('ROLLBACK');
        console.warn('Unable to apply Turso ledger snapshot:', error instanceof Error ? error.message : error);
    }
}
function getOrCreateWallet(accountId, lightningAddress) {
    return ensureWallet(accountId, lightningAddress);
}
function exportLedgerSnapshot(destinationPath) {
    (0, fs_1.mkdirSync)((0, path_1.dirname)(destinationPath), { recursive: true });
    const walletRows = database.prepare('SELECT * FROM wallets').all();
    const roundRows = database.prepare('SELECT data_json FROM rounds').all();
    const historyRows = database.prepare('SELECT data_json FROM history').all();
    const transactionRows = database.prepare('SELECT data_json FROM transactions').all();
    const auditEventRows = database.prepare('SELECT data_json FROM audit_events').all();
    const invoiceRows = database.prepare('SELECT * FROM processed_invoices').all();
    const snapshot = {
        wallets: Object.fromEntries(walletRows.map((row) => [String(row.account_id), toWallet(row)])),
        rounds: Object.fromEntries(roundRows.map((row) => {
            const round = parseJson(row.data_json);
            return [round.id, round];
        })),
        history: historyRows.map((row) => parseJson(row.data_json)),
        transactions: transactionRows.map((row) => parseJson(row.data_json)),
        auditEvents: auditEventRows.map((row) => parseJson(row.data_json)),
        processedInvoices: Object.fromEntries(invoiceRows.map((row) => [row.invoice_id, {
                purpose: row.purpose,
                walletId: row.wallet_id,
                amountSats: row.amount_sats,
                processedAt: row.processed_at,
            }])),
    };
    (0, fs_1.writeFileSync)(destinationPath, JSON.stringify(snapshot, null, 2), 'utf8');
    return destinationPath;
}
function closeStore() {
    database.close();
}
function syncWalletContext(context) {
    const wallet = ensureWallet(context.accountId, context.lightningAddress);
    database.prepare(`UPDATE wallets SET last_known_speed_balance_sats = ?, updated_at = ? WHERE account_id = ?`)
        .run(context.balanceBtc ?? wallet.lastKnownSpeedBalanceSats, new Date().toISOString(), context.accountId);
    scheduleLedgerMirrorPush();
    return ensureWallet(context.accountId);
}
function bindWalletLightningAddress(accountId, lightningAddress) {
    const wallet = ensureWallet(accountId);
    const normalized = normalizeLightningAddress(lightningAddress);
    if (!normalized)
        throw new Error('Lightning address is required');
    if (wallet.lightningAddress && wallet.lightningAddress !== normalized) {
        throw new Error('This wallet is bound to a different lightning address');
    }
    if (!wallet.lightningAddress) {
        database.prepare('UPDATE wallets SET lightning_address = ?, updated_at = ? WHERE account_id = ?')
            .run(normalized, new Date().toISOString(), accountId);
    }
    return ensureWallet(accountId);
}
function setWalletHold(accountId, holdSats) {
    ensureWallet(accountId);
    database.prepare('UPDATE wallets SET hold_sats = ?, updated_at = ? WHERE account_id = ?')
        .run(Math.max(0, Math.floor(Number(holdSats) || 0)), new Date().toISOString(), accountId);
    scheduleLedgerMirrorPush();
    return ensureWallet(accountId);
}
function setPendingWithdrawal(accountId, pendingWithdrawal) {
    ensureWallet(accountId);
    database.prepare('UPDATE wallets SET pending_withdrawal_json = ?, updated_at = ? WHERE account_id = ?')
        .run(pendingWithdrawal ? JSON.stringify(pendingWithdrawal) : null, new Date().toISOString(), accountId);
    scheduleLedgerMirrorPush();
    return ensureWallet(accountId);
}
function hasProcessedInvoice(invoiceId) {
    return Boolean(database.prepare('SELECT 1 FROM processed_invoices WHERE invoice_id = ?').get(invoiceId));
}
function creditProcessedTopUp(params) {
    database.exec('BEGIN IMMEDIATE');
    try {
        if (hasProcessedInvoice(params.invoiceId)) {
            database.exec('COMMIT');
            const wallet = ensureWallet(params.accountId);
            return { credited: false, wallet, balanceBefore: wallet.balance, balanceAfter: wallet.balance };
        }
        const wallet = ensureWallet(params.accountId);
        const balanceBefore = wallet.balance;
        const balanceAfter = balanceBefore + Math.floor(params.amountSats);
        const now = new Date().toISOString();
        database.prepare('UPDATE wallets SET balance = ?, updated_at = ? WHERE account_id = ?').run(balanceAfter, now, params.accountId);
        database.prepare(`INSERT INTO processed_invoices (invoice_id, purpose, wallet_id, amount_sats, processed_at) VALUES (?, 'topup', ?, ?, ?)`)
            .run(params.invoiceId, params.accountId, Math.floor(params.amountSats), now);
        database.exec('COMMIT');
        scheduleLedgerMirrorPush();
        return { credited: true, wallet: ensureWallet(params.accountId), balanceBefore, balanceAfter };
    }
    catch (error) {
        database.exec('ROLLBACK');
        throw error;
    }
}
function updateWalletBalance(accountId, nextBalance) {
    ensureWallet(accountId);
    database.prepare('UPDATE wallets SET balance = ?, updated_at = ? WHERE account_id = ?')
        .run(Math.max(0, Math.floor(Number(nextBalance) || 0)), new Date().toISOString(), accountId);
    scheduleLedgerMirrorPush();
    return ensureWallet(accountId);
}
function placeBet(round) {
    database.exec('BEGIN IMMEDIATE');
    try {
        const wallet = ensureWallet(round.accountId);
        const activeRound = database.prepare(`SELECT 1 FROM rounds WHERE account_id = ? AND stage = 'awaiting-pick' LIMIT 1`)
            .get(round.accountId);
        if (activeRound) {
            database.exec('COMMIT');
            return { ok: false, reason: 'active-round', wallet };
        }
        if (wallet.balance < round.betAmount) {
            database.exec('COMMIT');
            return { ok: false, reason: 'insufficient-balance', wallet };
        }
        const existingBet = database.prepare(`SELECT 1 FROM transactions WHERE account_id = ? AND kind = 'bet_placed' LIMIT 1`)
            .get(round.accountId);
        round.firstBet = !existingBet;
        const balanceAfter = wallet.balance - round.betAmount;
        database.prepare('UPDATE wallets SET balance = ?, updated_at = ? WHERE account_id = ?')
            .run(balanceAfter, new Date().toISOString(), round.accountId);
        saveRound(round);
        appendTransaction({
            playerId: round.playerId,
            accountId: round.accountId,
            roundId: round.id,
            externalId: null,
            kind: 'bet_placed',
            direction: 'debit',
            status: 'completed',
            amount: round.betAmount,
            currency: 'SATS',
            provider: 'internal',
            note: 'Bet locked from game balance',
            metadata: { moleCount: round.moleCount },
            balanceBefore: wallet.balance,
            balanceAfter,
            lightningAddress: wallet.lightningAddress ?? null,
        });
        appendAuditEvent({
            accountId: round.accountId,
            eventType: 'round.bet_placed',
            source: 'game',
            referenceId: round.id,
            details: { betAmount: round.betAmount, moleCount: round.moleCount, firstBet: round.firstBet === true },
        });
        database.exec('COMMIT');
        scheduleLedgerMirrorPush();
        return { ok: true, round, wallet: ensureWallet(round.accountId) };
    }
    catch (error) {
        database.exec('ROLLBACK');
        throw error;
    }
}
function rollbackFailedWithdrawal(accountId, amountSats, transactionId) {
    database.exec('BEGIN IMMEDIATE');
    try {
        const wallet = ensureWallet(accountId);
        const nextBalance = wallet.balance + amountSats;
        database.prepare(`
      UPDATE wallets
      SET balance = ?, hold_sats = 0, pending_withdrawal_json = NULL, updated_at = ?
      WHERE account_id = ?
    `).run(nextBalance, new Date().toISOString(), accountId);
        const row = database.prepare('SELECT data_json FROM transactions WHERE id = ? AND account_id = ?')
            .get(transactionId, accountId);
        if (!row?.data_json) {
            throw new Error('Pending withdrawal transaction was not found.');
        }
        const transaction = parseJson(row.data_json);
        transaction.status = 'failed';
        transaction.note = 'Speed Wallet withdrawal failed; reserved sats returned to balance';
        database.prepare('UPDATE transactions SET status = ?, data_json = ? WHERE id = ?')
            .run('failed', JSON.stringify(transaction), transactionId);
        database.exec('COMMIT');
        scheduleLedgerMirrorPush();
        return ensureWallet(accountId);
    }
    catch (error) {
        database.exec('ROLLBACK');
        throw error;
    }
}
function settleRoundLoss(round, selectedHole) {
    database.exec('BEGIN IMMEDIATE');
    try {
        const storedRound = getRound(round.id);
        if (!storedRound || storedRound.accountId !== round.accountId || storedRound.stage !== 'awaiting-pick') {
            database.exec('COMMIT');
            return { settled: false, round: storedRound ?? round, wallet: ensureWallet(round.accountId) };
        }
        const settledRound = {
            ...round,
            stage: 'lost',
            multiplier: 0,
            payout: 0,
        };
        const wallet = ensureWallet(round.accountId);
        saveRound(settledRound);
        appendHistory(settledRound, 'loss', 0, 0, wallet.balance, wallet.balance);
        appendTransaction({
            playerId: settledRound.playerId,
            accountId: settledRound.accountId,
            roundId: settledRound.id,
            externalId: null,
            kind: 'round_lost',
            direction: 'debit',
            status: 'completed',
            amount: 0,
            currency: 'SATS',
            provider: 'internal',
            note: 'Round lost',
            metadata: { selectedHole },
            balanceBefore: wallet.balance,
            balanceAfter: wallet.balance,
            lightningAddress: wallet.lightningAddress ?? null,
        });
        appendAuditEvent({
            accountId: settledRound.accountId,
            eventType: 'round.lost',
            source: 'game',
            referenceId: settledRound.id,
            details: { betAmount: settledRound.betAmount, moleCount: settledRound.moleCount, selectedHole, hitCount: settledRound.hitCount },
        });
        database.exec('COMMIT');
        scheduleLedgerMirrorPush();
        return { settled: true, round: settledRound, wallet: ensureWallet(round.accountId) };
    }
    catch (error) {
        database.exec('ROLLBACK');
        throw error;
    }
}
function settleRoundPayout(round, result) {
    database.exec('BEGIN IMMEDIATE');
    try {
        const storedRound = getRound(round.id);
        if (!storedRound || storedRound.accountId !== round.accountId || storedRound.stage !== 'awaiting-pick') {
            database.exec('COMMIT');
            return { settled: false, round: storedRound ?? round, wallet: ensureWallet(round.accountId) };
        }
        const settledRound = {
            ...round,
            stage: result === 'cashout' ? 'cashed-out' : 'won-all',
        };
        const wallet = ensureWallet(round.accountId);
        const balanceBefore = wallet.balance;
        const balanceAfter = balanceBefore + settledRound.payout;
        saveRound(settledRound);
        database.prepare('UPDATE wallets SET balance = ?, updated_at = ? WHERE account_id = ?')
            .run(balanceAfter, new Date().toISOString(), round.accountId);
        appendHistory(settledRound, result, settledRound.multiplier, settledRound.payout, balanceBefore, balanceAfter);
        appendTransaction({
            playerId: settledRound.playerId,
            accountId: settledRound.accountId,
            roundId: settledRound.id,
            externalId: null,
            kind: result === 'cashout' ? 'cashout' : 'max_win',
            direction: 'credit',
            status: 'completed',
            amount: settledRound.payout,
            currency: 'SATS',
            provider: 'internal',
            note: result === 'cashout' ? 'Round cashed out to game balance' : 'Round completed with max win',
            metadata: { hitCount: settledRound.hitCount },
            balanceBefore,
            balanceAfter,
            lightningAddress: wallet.lightningAddress,
        });
        appendAuditEvent({
            accountId: settledRound.accountId,
            eventType: result === 'cashout' ? 'round.cashed_out' : 'round.max_win',
            source: 'game',
            referenceId: settledRound.id,
            details: {
                betAmount: settledRound.betAmount,
                moleCount: settledRound.moleCount,
                hitCount: settledRound.hitCount,
                multiplier: settledRound.multiplier,
                payout: settledRound.payout,
            },
        });
        database.exec('COMMIT');
        scheduleLedgerMirrorPush();
        return { settled: true, round: settledRound, wallet: ensureWallet(round.accountId) };
    }
    catch (error) {
        database.exec('ROLLBACK');
        throw error;
    }
}
function saveRound(round) {
    round.updatedAt = new Date().toISOString();
    database.prepare(`
    INSERT INTO rounds (id, player_id, account_id, stage, created_at, updated_at, data_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET player_id = excluded.player_id, account_id = excluded.account_id, stage = excluded.stage, updated_at = excluded.updated_at, data_json = excluded.data_json
  `).run(round.id, round.playerId, round.accountId, round.stage, round.createdAt, round.updatedAt, JSON.stringify(round));
    scheduleLedgerMirrorPush();
    return round;
}
function createRoundId() { return (0, crypto_1.randomUUID)(); }
function createTransactionId() { return (0, crypto_1.randomUUID)(); }
function getRound(roundId) {
    const row = database.prepare('SELECT data_json FROM rounds WHERE id = ?').get(roundId);
    return row?.data_json ? parseJson(row.data_json) : undefined;
}
function getLatestActiveRound(accountId) {
    const row = database.prepare(`SELECT data_json FROM rounds WHERE account_id = ? AND stage = 'awaiting-pick' ORDER BY updated_at DESC LIMIT 1`).get(accountId);
    return row?.data_json ? parseJson(row.data_json) : null;
}
function listTransactions(accountId) {
    const rows = accountId
        ? database.prepare('SELECT data_json FROM transactions WHERE account_id = ? ORDER BY created_at DESC').all(accountId)
        : database.prepare('SELECT data_json FROM transactions ORDER BY created_at DESC').all();
    return rows.map((row) => parseJson(row.data_json));
}
function appendAuditEvent(params) {
    const event = {
        id: (0, crypto_1.randomUUID)(),
        createdAt: new Date().toISOString(),
        ...params,
    };
    database.prepare('INSERT INTO audit_events (id, account_id, event_type, source, reference_id, created_at, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(event.id, event.accountId, event.eventType, event.source, event.referenceId, event.createdAt, JSON.stringify(event));
    scheduleLedgerMirrorPush();
    return event;
}
function getAccountAudit(accountId) {
    const wallet = getOrCreateWallet(accountId);
    const roundRows = database.prepare('SELECT data_json FROM rounds WHERE account_id = ? ORDER BY created_at DESC').all(accountId);
    const invoiceRows = database.prepare('SELECT invoice_id, purpose, wallet_id, amount_sats, processed_at FROM processed_invoices WHERE wallet_id = ? ORDER BY processed_at DESC').all(accountId);
    const auditRows = database.prepare('SELECT data_json FROM audit_events WHERE account_id = ? ORDER BY created_at DESC').all(accountId);
    return {
        wallet,
        rounds: roundRows.map((row) => parseJson(row.data_json)),
        history: listHistory(accountId),
        transactions: listTransactions(accountId),
        processedInvoices: invoiceRows,
        auditEvents: auditRows.map((row) => parseJson(row.data_json)),
    };
}
function findAccountsByLightningAddress(lightningAddress) {
    const normalized = normalizeLightningAddress(lightningAddress);
    if (!normalized)
        return [];
    const rows = database.prepare(`
    SELECT account_id, balance, updated_at
    FROM wallets
    WHERE lower(lightning_address) = ?
    ORDER BY updated_at DESC
  `).all(normalized);
    return rows.map((row) => ({
        accountId: row.account_id,
        balance: Number(row.balance) || 0,
        updatedAt: row.updated_at,
    }));
}
function appendTransaction(entry) {
    const transaction = { id: createTransactionId(), createdAt: new Date().toISOString(), ...entry };
    database.prepare(`INSERT INTO transactions (id, player_id, account_id, external_id, kind, status, created_at, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(transaction.id, transaction.playerId, transaction.accountId, transaction.externalId, transaction.kind, transaction.status, transaction.createdAt, JSON.stringify(transaction));
    scheduleLedgerMirrorPush();
    return transaction;
}
function updateTransactionStatus(externalId, kind, status) {
    const row = database.prepare(`SELECT id, data_json FROM transactions WHERE external_id = ? AND kind = ? ORDER BY created_at ASC LIMIT 1`).get(externalId, kind);
    if (!row?.id || !row.data_json)
        return undefined;
    const transaction = parseJson(row.data_json);
    transaction.status = status;
    database.prepare('UPDATE transactions SET status = ?, data_json = ? WHERE id = ?').run(status, JSON.stringify(transaction), row.id);
    scheduleLedgerMirrorPush();
    return transaction;
}
function listHistory(accountId) {
    const rows = accountId
        ? database.prepare('SELECT data_json FROM history WHERE account_id = ? ORDER BY created_at DESC').all(accountId)
        : database.prepare('SELECT data_json FROM history ORDER BY created_at DESC').all();
    return rows.map((row) => parseJson(row.data_json));
}
function appendHistory(round, result, multiplier, payout, balanceBefore, balanceAfter) {
    const wallet = ensureWallet(round.accountId);
    const entry = {
        id: (0, crypto_1.randomUUID)(),
        playerId: round.playerId,
        accountId: round.accountId,
        roundId: round.id,
        result,
        betAmount: round.betAmount,
        moleCount: round.moleCount,
        roundReached: round.hitCount,
        multiplier,
        payout,
        balanceBefore: typeof balanceBefore === 'number' ? balanceBefore : wallet.balance,
        balanceAfter: typeof balanceAfter === 'number' ? balanceAfter : wallet.balance,
        lightningAddress: wallet.lightningAddress ?? null,
        createdAt: new Date().toISOString(),
    };
    database.prepare('INSERT INTO history (id, player_id, account_id, created_at, data_json) VALUES (?, ?, ?, ?, ?)')
        .run(entry.id, entry.playerId, entry.accountId, entry.createdAt, JSON.stringify(entry));
    scheduleLedgerMirrorPush();
    return entry;
}
