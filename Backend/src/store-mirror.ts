import { resolve } from 'path'
import { readFileSync } from 'fs'

import { exportLedgerSnapshot, restoreLedgerSnapshot, setLedgerMirrorPush } from './store'

const tursoUrl = process.env.TURSO_DATABASE_URL?.trim()
const tursoAuthToken = process.env.TURSO_AUTH_TOKEN?.trim()

let mirrorDb: {
  connect: () => Promise<void>
  exec: (sql: string) => Promise<void>
  prepare: (sql: string) => Promise<{
    get: (...args: unknown[]) => Promise<Record<string, unknown> | undefined>
    run: (...args: unknown[]) => Promise<unknown>
  }>
  push: () => Promise<void>
  pull: () => Promise<boolean>
  close: () => Promise<void>
} | null = null

let pushQueue: Promise<void> = Promise.resolve()

async function pushLedgerSnapshot(): Promise<void> {
  if (!mirrorDb) return

  const snapshotPath = resolve('/tmp/moles-turso-ledger-snapshot.json')
  exportLedgerSnapshot(snapshotPath)
  const snapshot = readFileSync(snapshotPath, 'utf8')

  const statement = await mirrorDb.prepare(`
    INSERT INTO moles_ledger_snapshot (id, data_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at
  `)
  await statement.run('main', snapshot, new Date().toISOString())
  await mirrorDb.push()
}

export async function initializeLedgerMirror(): Promise<'turso' | 'ephemeral'> {
  if (!tursoUrl || !tursoAuthToken) {
    return 'ephemeral'
  }

  const { connect } = await import('@tursodatabase/sync')
  const connectedDb = await connect({
    path: '/tmp/moles-turso-ledger.db',
    url: tursoUrl,
    authToken: tursoAuthToken,
  })
  mirrorDb = connectedDb
  const db = connectedDb

  await db.connect()
  await db.pull()
  await db.exec(`
    CREATE TABLE IF NOT EXISTS moles_ledger_snapshot (
      id TEXT PRIMARY KEY,
      data_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)

  const statement = await db.prepare('SELECT data_json FROM moles_ledger_snapshot WHERE id = ?')
  const row = await statement.get('main')
  if (row?.data_json && typeof row.data_json === 'string') {
    restoreLedgerSnapshot(row.data_json)
  } else {
    await pushLedgerSnapshot()
  }

  setLedgerMirrorPush(() => {
    pushQueue = pushQueue
      .catch(() => undefined)
      .then(pushLedgerSnapshot)
      .catch((error) => {
        console.warn('Unable to sync ledger snapshot to Turso:', error instanceof Error ? error.message : error)
      })
    return pushQueue
  })

  return 'turso'
}

export async function closeLedgerMirror(): Promise<void> {
  if (!mirrorDb) return
  await mirrorDb.push()
  await mirrorDb.close()
  mirrorDb = null
}
