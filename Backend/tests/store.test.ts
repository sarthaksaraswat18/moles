import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import type { GameRound } from '../src/types'

const testDirectory = mkdtempSync(join(tmpdir(), 'moles-ledger-test-'))
process.env.LEDGER_DB_PATH = join(testDirectory, 'ledger.db')
process.env.LEDGER_FILE_PATH = join(testDirectory, 'missing-ledger.json')

let store: typeof import('../src/store')

before(async () => {
  store = await import('../src/store')
})

after(() => {
  store.closeStore()
  rmSync(testDirectory, { recursive: true, force: true })
})

function makeRound(accountId: string, id: string): GameRound {
  const now = new Date().toISOString()
  return {
    id,
    playerId: accountId,
    accountId,
    betAmount: 20,
    moleCount: 6,
    stage: 'awaiting-pick',
    currentRound: 1,
    hitCount: 0,
    payout: 0,
    multiplier: 0,
    revealedHistory: [],
    payoutSent: false,
    createdAt: now,
    updatedAt: now,
  }
}

test('bet placement prevents a second active round and preserves first-bet state', () => {
  const accountId = 'round-test-account'
  store.updateWalletBalance(accountId, 100)

  const first = store.placeBet(makeRound(accountId, 'round-one'))
  assert.equal(first.ok, true)
  if (!first.ok) return
  assert.equal(first.round.firstBet, true)
  assert.equal(first.wallet.balance, 80)

  const rejected = store.placeBet(makeRound(accountId, 'round-two'))
  assert.equal(rejected.ok, false)
  if (rejected.ok) return
  assert.equal(rejected.reason, 'active-round')
  assert.equal(rejected.wallet.balance, 80)

  const completedRound = store.getRound('round-one')
  assert.ok(completedRound)
  completedRound.stage = 'lost'
  store.saveRound(completedRound)

  const later = store.placeBet(makeRound(accountId, 'round-three'))
  assert.equal(later.ok, true)
  if (!later.ok) return
  assert.equal(later.round.firstBet, false)
  assert.equal(later.wallet.balance, 60)
})

test('failed withdrawal returns the reserved amount to the current balance atomically', () => {
  const accountId = 'withdraw-test-account'
  store.updateWalletBalance(accountId, 100)
  store.updateWalletBalance(accountId, 80)
  store.setWalletHold(accountId, 20)
  store.setPendingWithdrawal(accountId, {
    withdrawalId: 'withdrawal-one',
    amountSats: 20,
    requestedAt: new Date().toISOString(),
    reason: 'manual_withdraw',
  })
  const transaction = store.appendTransaction({
    playerId: accountId,
    accountId,
    roundId: null,
    externalId: null,
    kind: 'withdrawal',
    direction: 'debit',
    status: 'pending',
    amount: 20,
    currency: 'SATS',
    provider: 'speed',
    note: 'Speed Wallet withdrawal requested',
    metadata: {},
  })

  store.updateWalletBalance(accountId, 65)
  const wallet = store.rollbackFailedWithdrawal(accountId, 20, transaction.id)

  assert.equal(wallet.balance, 85)
  assert.equal(wallet.holdSats, 0)
  assert.equal(wallet.pendingWithdrawal, null)
  assert.equal(store.listTransactions(accountId)[0]?.status, 'failed')
})

test('round payout and completion persist together and cannot be credited twice', () => {
  const accountId = 'cashout-test-account'
  store.updateWalletBalance(accountId, 100)
  const round = makeRound(accountId, 'cashout-round')
  const placement = store.placeBet(round)
  assert.equal(placement.ok, true)
  if (!placement.ok) return

  round.hitCount = 1
  round.currentRound = 2
  round.multiplier = 3
  round.payout = 60
  store.saveRound(round)

  const firstSettlement = store.settleRoundPayout(round, 'cashout')
  assert.equal(firstSettlement.settled, true)
  assert.equal(firstSettlement.wallet.balance, 140)
  assert.equal(firstSettlement.round.stage, 'cashed-out')

  const repeatedSettlement = store.settleRoundPayout(round, 'cashout')
  assert.equal(repeatedSettlement.settled, false)
  assert.equal(repeatedSettlement.wallet.balance, 140)
  assert.equal(store.listHistory(accountId).length, 1)
  assert.equal(store.listTransactions(accountId).filter((entry) => entry.kind === 'cashout').length, 1)
})

test('insufficient balance rejects bet placement without changing the wallet', () => {
  const accountId = 'insufficient-test-account'
  store.updateWalletBalance(accountId, 10)

  const round = makeRound(accountId, 'insufficient-round')
  round.betAmount = 20
  const result = store.placeBet(round)

  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.reason, 'insufficient-balance')
  assert.equal(result.wallet.balance, 10)
  assert.equal(store.getLatestActiveRound(accountId), null)
})

test('duplicate top-up invoice is credited once', () => {
  const accountId = 'duplicate-topup-test-account'
  const invoiceId = 'duplicate-invoice-test'

  const first = store.creditProcessedTopUp({ invoiceId, accountId, amountSats: 300 })
  const repeated = store.creditProcessedTopUp({ invoiceId, accountId, amountSats: 300 })

  assert.equal(first.credited, true)
  assert.equal(first.wallet.balance, 300)
  assert.equal(repeated.credited, false)
  assert.equal(repeated.wallet.balance, 300)
})

test('lost round state, history, and transaction persist together', () => {
  const accountId = 'loss-test-account'
  store.updateWalletBalance(accountId, 100)
  const round = makeRound(accountId, 'loss-round-test')
  const placement = store.placeBet(round)
  assert.equal(placement.ok, true)

  const settlement = store.settleRoundLoss(round, 2)

  assert.equal(settlement.settled, true)
  assert.equal(settlement.round.stage, 'lost')
  assert.equal(store.getRound(round.id)?.stage, 'lost')
  assert.equal(store.listHistory(accountId).length, 1)
  assert.equal(store.listHistory(accountId)[0]?.result, 'loss')
  assert.equal(store.listTransactions(accountId).filter((entry) => entry.kind === 'round_lost').length, 1)
})

test('ledger snapshot contains wallets and can be used for migration', () => {
  const accountId = 'snapshot-test-account'
  store.updateWalletBalance(accountId, 750)
  store.appendAuditEvent({
    accountId,
    eventType: 'deposit.webhook',
    source: 'speed-webhook',
    referenceId: 'snapshot-invoice',
    details: { credited: true, amountSats: 750 },
  })
  const snapshotPath = join(testDirectory, 'backup', 'ledger-latest.json')

  const exportedPath = store.exportLedgerSnapshot(snapshotPath)
  const snapshot = JSON.parse(readFileSync(exportedPath, 'utf8')) as {
    wallets?: Record<string, { balance: number }>
    auditEvents?: Array<{ accountId: string; eventType: string }>
  }

  assert.equal(snapshot.wallets?.[accountId]?.balance, 750)
  assert.equal(snapshot.auditEvents?.some((event) => event.accountId === accountId && event.eventType === 'deposit.webhook'), true)
})

test('account audit report includes provider evidence, transactions, and rounds', () => {
  const accountId = 'account-audit-test'
  const round = makeRound(accountId, 'account-audit-round')
  store.updateWalletBalance(accountId, 100)
  store.placeBet(round)
  store.appendAuditEvent({
    accountId,
    eventType: 'withdrawal.failed',
    source: 'speed-api',
    referenceId: 'withdrawal-request-1',
    details: { errorType: 'ProviderError' },
  })

  const report = store.getAccountAudit(accountId)

  assert.equal(report.wallet.balance, 80)
  assert.equal(report.rounds[0]?.id, round.id)
  assert.equal(report.transactions.some((entry) => entry.kind === 'bet_placed'), true)
  assert.equal(report.auditEvents.some((event) => event.eventType === 'withdrawal.failed'), true)
})

test('history lookup is scoped by account ID rather than player ID', () => {
  const accountId = 'history-account-test'
  const round = makeRound(accountId, 'history-round-test')
  round.playerId = 'separate-player-id'

  store.appendHistory(round, 'loss', 0, 0)

  const history = store.listHistory(accountId)
  assert.equal(history.length, 1)
  assert.equal(history[0]?.roundId, round.id)
})

test('wallet context cannot replace an existing Lightning-address binding', () => {
  const accountId = 'immutable-address-test-account'
  store.getOrCreateWallet(accountId, 'owner@speed.app')

  assert.throws(() => store.syncWalletContext({
    accountId,
    lightningAddress: 'attacker@example.com',
    lang: null,
    balanceBtc: null,
    balanceUsdt: null,
  }), /bound to a different lightning address/i)

  assert.equal(store.getOrCreateWallet(accountId).lightningAddress, 'owner@speed.app')
})