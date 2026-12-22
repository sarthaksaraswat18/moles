import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import './AdminDashboard.css'

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:4000'

type AuditTransaction = {
  id: string
  kind: string
  direction: 'credit' | 'debit'
  status: string
  amount: number
  currency: string
  externalId: string | null
  roundId: string | null
  note?: string
  balanceBefore?: number
  balanceAfter?: number
  createdAt: string
}

type AuditReveal = {
  round: number
  selectedHole: number
  revealedHoles: number[]
  hit: boolean
}

type AuditRound = {
  id: string
  stage: string
  betAmount: number
  moleCount: number
  hitCount: number
  multiplier: number
  payout: number
  revealedHistory: AuditReveal[]
  createdAt: string
  updatedAt: string
}

type AuditEvent = {
  id: string
  eventType: string
  source: string
  referenceId: string | null
  details: Record<string, unknown>
  createdAt: string
}

type AuditReport = {
  wallet: {
    accountId: string
    lightningAddress: string | null
    balance: number
    holdSats: number
    pendingWithdrawal: unknown
    updatedAt: string
  }
  rounds: AuditRound[]
  transactions: AuditTransaction[]
  history: Array<Record<string, unknown>>
  processedInvoices: Array<Record<string, unknown>>
  auditEvents: AuditEvent[]
}

type AuditMatch = {
  account: { accountId: string; balance: number; updatedAt: string }
  audit: AuditReport
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    cache: 'no-store',
    credentials: 'include',
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })
  const result = await response.json() as T & { error?: string }
  if (!response.ok) {
    throw new Error(result.error ?? `Request failed (${response.status}).`)
  }
  return result
}

function formatSats(value: unknown): string {
  const amount = Number(value)
  return Number.isFinite(amount) ? `${Math.floor(amount).toLocaleString()} sats` : '—'
}

function formatTime(value: unknown): string {
  if (typeof value !== 'string') return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

export default function AdminDashboard() {
  const [authenticated, setAuthenticated] = useState(false)
  const [sessionLoading, setSessionLoading] = useState(true)
  const [adminToken, setAdminToken] = useState('')
  const [lightningAddress, setLightningAddress] = useState('')
  const [matches, setMatches] = useState<AuditMatch[]>([])
  const [isSearching, setIsSearching] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    requestJson<{ authenticated: boolean }>('/api/admin/session')
      .then((response) => {
        if (active) setAuthenticated(response.authenticated)
      })
      .catch(() => {
        if (active) setAuthenticated(false)
      })
      .finally(() => {
        if (active) setSessionLoading(false)
      })

    return () => {
      active = false
    }
  }, [])

  async function logIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    try {
      await requestJson('/api/admin/session', {
        method: 'POST',
        body: JSON.stringify({ token: adminToken }),
      })
      setAdminToken('')
      setAuthenticated(true)
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Login failed.')
    }
  }

  async function logOut() {
    try {
      await requestJson('/api/admin/logout', { method: 'POST', body: '{}' })
    } finally {
      setAuthenticated(false)
      setMatches([])
      setLightningAddress('')
    }
  }

  async function searchAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setIsSearching(true)
    setError('')
    setMatches([])
    try {
      const query = new URLSearchParams({ lightningAddress: lightningAddress.trim() })
      const response = await requestJson<{ matches: AuditMatch[] }>(`/api/admin/audit?${query}`)
      setMatches(response.matches)
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Audit lookup failed.')
    } finally {
      setIsSearching(false)
    }
  }

  if (sessionLoading) {
    return <main className="adminShell"><div className="adminLoading">Checking admin session...</div></main>
  }

  if (!authenticated) {
    return (
      <main className="adminShell adminLoginShell">
        <section className="adminLogin">
          <div className="adminEyebrow">MOLES / PRIVATE TOOLS</div>
          <h1>Audit access</h1>
          <p>Sign in with the audit token configured on the backend.</p>
          <form onSubmit={logIn} className="adminLoginForm">
            <label htmlFor="admin-token">Admin token</label>
            <input
              id="admin-token"
              type="password"
              autoComplete="current-password"
              value={adminToken}
              onChange={(event) => setAdminToken(event.target.value)}
              required
            />
            <button type="submit" disabled={!adminToken}>Sign in</button>
          </form>
          {error ? <div className="adminError" role="alert">{error}</div> : null}
        </section>
      </main>
    )
  }

  return (
    <main className="adminShell">
      <header className="adminTopbar">
        <div>
          <div className="adminEyebrow">MOLES / OPERATIONS</div>
          <h1>Account audit</h1>
        </div>
        <button type="button" className="adminLogout" onClick={() => void logOut()}>Sign out</button>
      </header>

      <section className="auditSearchSection">
        <form className="auditSearchForm" onSubmit={searchAccount}>
          <label htmlFor="lightning-address">Player Lightning address</label>
          <div className="auditSearchControls">
            <input
              id="lightning-address"
              type="text"
              autoComplete="off"
              placeholder="name@wallet.example"
              value={lightningAddress}
              onChange={(event) => setLightningAddress(event.target.value)}
              required
            />
            <button type="submit" disabled={isSearching || !lightningAddress.trim()}>
              {isSearching ? 'Searching...' : 'Find account'}
            </button>
          </div>
        </form>
        {error ? <div className="adminError" role="alert">{error}</div> : null}
        <p>Reports show recorded ledger/provider evidence; they do not independently prove who controlled a wallet.</p>
      </section>

      {matches.map(({ account, audit }) => (
        <article className="auditAccount" key={account.accountId}>
          <header className="auditAccountHeader">
            <div>
              <h2>{audit.wallet.lightningAddress || lightningAddress}</h2>
              <div className="auditAccountId">Account {account.accountId}</div>
            </div>
            <div className="auditBalance">{formatSats(audit.wallet.balance)}</div>
          </header>

          <div className="auditStats">
            <div><span>Balance</span><strong>{formatSats(audit.wallet.balance)}</strong></div>
            <div><span>On hold</span><strong>{formatSats(audit.wallet.holdSats)}</strong></div>
            <div><span>Rounds</span><strong>{audit.rounds.length}</strong></div>
            <div><span>Transactions</span><strong>{audit.transactions.length}</strong></div>
            <div><span>Processed invoices</span><strong>{audit.processedInvoices.length}</strong></div>
          </div>

          {audit.wallet.pendingWithdrawal ? (
            <section className="auditSection">
              <h3>Pending withdrawal</h3>
              <pre>{pretty(audit.wallet.pendingWithdrawal)}</pre>
            </section>
          ) : null}

          <section className="auditSection">
            <h3>Deposits and withdrawals</h3>
            {audit.transactions.length ? audit.transactions.map((transaction) => (
              <details className="auditRow" key={transaction.id}>
                <summary>
                  <span className="auditEventTime">{formatTime(transaction.createdAt)}</span>
                  <strong>{transaction.kind.replaceAll('_', ' ')}</strong>
                  <span className={`auditStatus status-${transaction.status}`}>{transaction.status}</span>
                  <span className="auditAmount">{transaction.direction === 'debit' ? '-' : '+'}{formatSats(transaction.amount)}</span>
                </summary>
                <div className="auditDetailGrid">
                  <div><span>Reference</span><code>{transaction.externalId || transaction.roundId || transaction.id}</code></div>
                  <div><span>Balance before</span><strong>{formatSats(transaction.balanceBefore)}</strong></div>
                  <div><span>Balance after</span><strong>{formatSats(transaction.balanceAfter)}</strong></div>
                  <div className="auditDetailWide"><span>Record note</span><p>{transaction.note || '—'}</p></div>
                </div>
              </details>
            )) : <p className="auditEmpty">No wallet transactions recorded.</p>}
          </section>

          <section className="auditSection">
            <h3>Rounds and picks</h3>
            {audit.rounds.length ? audit.rounds.map((round) => (
              <details className="auditRow auditRound" key={round.id}>
                <summary>
                  <span className="auditEventTime">{formatTime(round.createdAt)}</span>
                  <strong>{round.moleCount} moles / {formatSats(round.betAmount)}</strong>
                  <span className={`auditStatus status-${round.stage}`}>{round.stage}</span>
                  <span className="auditAmount">{round.multiplier > 0 ? `${round.multiplier.toFixed(2)}x / ${formatSats(round.payout)}` : `${round.hitCount} hits`}</span>
                </summary>
                <div className="auditRoundMeta">Round ID <code>{round.id}</code> · updated {formatTime(round.updatedAt)}</div>
                {round.revealedHistory?.length ? (
                  <div className="auditPicks">
                    {round.revealedHistory.map((pick, index) => (
                      <div className="auditPick" key={`${round.id}-${index}`}>
                        <strong>Pick {pick.round}</strong>
                        <span>Hole {pick.selectedHole + 1}</span>
                        <span className={pick.hit ? 'pickHit' : 'pickMiss'}>{pick.hit ? 'Hit' : 'Miss'}</span>
                        <span>Revealed holes: {pick.revealedHoles.map((hole) => hole + 1).join(', ')}</span>
                      </div>
                    ))}
                  </div>
                ) : <p className="auditEmpty">No picks recorded.</p>}
              </details>
            )) : <p className="auditEmpty">No rounds recorded.</p>}
          </section>

          <section className="auditSection">
            <h3>Provider and game audit events</h3>
            {audit.auditEvents.length ? audit.auditEvents.map((event) => (
              <details className="auditRow" key={event.id}>
                <summary>
                  <span className="auditEventTime">{formatTime(event.createdAt)}</span>
                  <strong>{event.eventType.replaceAll('.', ' ')}</strong>
                  <span className="auditStatus">{event.source}</span>
                  <code className="auditReference">{event.referenceId || '—'}</code>
                </summary>
                <pre>{pretty(event.details)}</pre>
              </details>
            )) : <p className="auditEmpty">No audit events recorded.</p>}
          </section>

          <section className="auditSection">
            <h3>Processed deposit invoices</h3>
            {audit.processedInvoices.length ? <pre>{pretty(audit.processedInvoices)}</pre> : <p className="auditEmpty">No credited invoices recorded.</p>}
          </section>
        </article>
      ))}
    </main>
  )
}