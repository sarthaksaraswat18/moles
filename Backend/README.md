# Moles Backend

This is the `Node + TypeScript + Express` backend for the Moles mini-app, built around `Speed Wallet` as the payment rail.

## Scripts

- `npm run dev` starts the API in watch mode
- `npm run build` compiles TypeScript to `dist`
- `npm test` runs backend wallet and game transaction tests
- `npm run start` runs the compiled server

## Environment

Copy `.env.example` to `.env` and add your `Speed` secret API key.

- `SPEED_SECRET_KEY` is required for creating deposits and withdrawals
- `SPEED_WEBHOOK_SECRET` is required and must match the `x-speed-webhook-secret` header sent to the webhook endpoint
- Use a `sk_test...` key while building against Speed test mode
- `FRONTEND_ORIGIN` should match your mini-app frontend host
- `LEDGER_DB_PATH` controls the SQLite database location. The default is `Backend/data/ledger.db`, independent of the server's launch directory
- `LEDGER_BACKUP_PATH` controls where JSON migration/recovery snapshots are written. On Render, it defaults to `/var/data/backups/ledger-latest.json`.

### Render persistence

Free Render services have an ephemeral filesystem. For hosted persistence at no extra cost, create a Turso database and set `TURSO_DATABASE_URL` plus `TURSO_AUTH_TOKEN` on the Render service. The backend will synchronize a local SQLite mirror to Turso and restore it on startup.

Without Turso credentials or a paid disk, the backend uses `/tmp/moles-data/ledger.db`, where balances and history can be lost after redeploys or restarts.

For paid persistence:

1. Attach a Render persistent disk with mount path `/var/data`.
2. Set `LEDGER_DB_PATH=/var/data/ledger.db`.
3. Keep the service at one instance; Render disks are not shared across instances.

Do not set `LEDGER_DB_PATH=/var/data/ledger.db` on the free tier unless `/var/data` is mounted.

The backend creates a JSON ledger snapshot at startup and daily at 03:00. The snapshot contains wallets, active rounds, history, transactions, and processed invoices. Use it for migration/recovery before switching to a fresh SQLite database, and keep Render disk snapshots enabled as the primary database backup.

For deposits to settle into the in-game balance, Speed must be able to reach your webhook endpoint at `POST /api/webhooks/speed/payments`, including the configured webhook secret header. During local development, expose the backend with a tunnel and register that public URL in your Speed dashboard.

## Endpoints

- `GET /api/health`
- `GET /api/wallet/context`
- `POST /api/wallet/context`
- `POST /api/wallet/deposit-request`
- `POST /api/webhooks/speed/payments`
- `POST /api/game/rounds`
- `POST /api/game/reveal`
- `POST /api/game/cashout`
- `GET /api/game/history`
- `GET /api/admin/audit/:accountId` (requires `AUDIT_ADMIN_TOKEN`)
- `POST /api/wallet/withdraw`
- `POST /api/payouts`

The public game config deliberately returns multipliers but not server-side chance tables. History requires an account ID, and reveal/cashout requests require the account ID that owns the round.

### Account audit reports

Set a long, unique `AUDIT_ADMIN_TOKEN` in Render. The read-only endpoint returns the wallet, processed deposit invoices, wallet transactions, complete rounds including revealed picks, game history, and append-only audit events. It records deposit requests and verification/webhook outcomes, bet placements and picks, and withdrawal requests/provider results/failures.

Call it from a trusted terminal only; do not put the admin token in frontend code or share it with players:

```sh
curl.exe -H "Authorization: Bearer $AUDIT_ADMIN_TOKEN" https://YOUR-BACKEND.onrender.com/api/admin/audit/ACCOUNT_ID
```

## Speed Wallet Flow

### Deposits

1. Frontend sends the user `acct` to `POST /api/wallet/deposit-request`
2. Backend creates a `Speed payment` object via `POST /payments`
3. Backend returns a Speed mini-app prompt payload with the `payment_request`
4. Frontend sends that JSON to the Speed Wallet webview bridge
5. If no embedded bridge is available, the frontend can still show the raw Lightning invoice as a fallback
6. Speed webhook confirmation credits the in-game balance through `POST /api/webhooks/speed/payments`

### Betting

- Bets are deducted from the app ledger only after a Speed-funded game balance exists
- Round logic stays server-side
- Cashout and max-win credit the in-game balance, not the external wallet directly

### Withdrawals

1. Backend reads the user `p_add` Lightning address from wallet context
2. `POST /api/wallet/withdraw` calls Speed `Instant Send` via `POST /send`
3. App balance is reduced only when the payout request is accepted

## Notes

- Edit `config/game-config.json` to change the multiplier and round chance tables. The backend reloads that file automatically on the next request, even when running the compiled `dist` server.
- Wallets, rounds, payout history, and Speed transaction records are persisted to SQLite at `LEDGER_DB_PATH` (default `./data/ledger.db`). Round payouts and their completion records are committed atomically, so a backend interruption cannot leave a completed payout uncredited.
- Deposits and withdrawals now depend on real Speed API credentials
- Rate limiting, request-size limits, security headers, explicit production CORS, and webhook authentication are enabled
- Wallets, rounds, payouts, and webhook events are persisted in SQLite with WAL mode and transactional invoice crediting. Configure backups for the database file and its WAL companion.
- Production account routes require the Speed account ID and Lightning address to be present in the Speed Wallet context.
