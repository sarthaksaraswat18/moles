"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const cors_1 = __importDefault(require("cors"));
const dotenv_1 = __importDefault(require("dotenv"));
const express_1 = __importDefault(require("express"));
const node_cron_1 = __importDefault(require("node-cron"));
const express_rate_limit_1 = __importDefault(require("express-rate-limit"));
const helmet_1 = __importDefault(require("helmet"));
const crypto_1 = require("crypto");
const game_1 = require("./game");
const speed_1 = require("./speed");
const store_1 = require("./store");
const store_mirror_1 = require("./store-mirror");
dotenv_1.default.config();
const app = (0, express_1.default)();
app.set('trust proxy', 1);
const port = Number(process.env.PORT ?? 4000);
const keepaliveTimeoutMs = Number(process.env.KEEPALIVE_TIMEOUT_MS ?? 10000);
const keepaliveIntervalMinutes = Number(process.env.KEEPALIVE_INTERVAL_MINUTES ?? 5);
const speedWebhookSecret = process.env.SPEED_WEBHOOK_SECRET?.trim() ?? '';
const isProduction = process.env.NODE_ENV === 'production';
const keepaliveUrls = [
    ...(process.env.KEEPALIVE_URL ? process.env.KEEPALIVE_URL.split(',').map((value) => value.trim()).filter(Boolean) : []),
    `http://localhost:${port}/api/health`,
].filter((value, index, array) => array.indexOf(value) === index);
const defaultAllowedOrigins = isProduction
    ? []
    : [
        'http://localhost:4173',
        'http://127.0.0.1:4173',
        'http://localhost:5173',
        'http://127.0.0.1:5173',
        'http://localhost:5174',
        'http://127.0.0.1:5174',
    ];
const configuredAllowedOrigins = process.env.FRONTEND_ORIGIN
    ? process.env.FRONTEND_ORIGIN.split(',').map((origin) => origin.trim()).filter(Boolean)
    : [];
const allowedOrigins = new Set([...defaultAllowedOrigins, ...configuredAllowedOrigins]);
function isAllowedOrigin(origin) {
    if (!origin) {
        return true;
    }
    if (allowedOrigins.has(origin)) {
        return true;
    }
    try {
        const { hostname, protocol } = new URL(origin);
        const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1';
        return !isProduction && protocol === 'http:' && isLocalhost;
    }
    catch {
        return false;
    }
}
app.use((0, cors_1.default)({
    origin: (origin, callback) => {
        callback(null, isAllowedOrigin(origin));
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-Speed-Lightning-Address', 'Authorization'],
    credentials: true,
}));
app.use('/api', (_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
});
app.use((0, helmet_1.default)());
app.use(express_1.default.json({ limit: '32kb' }));
app.use((0, express_rate_limit_1.default)({
    windowMs: 60 * 1000,
    limit: 120,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many requests. Please try again shortly.' },
}));
const adminLoginRateLimit = (0, express_rate_limit_1.default)({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many admin login attempts. Try again later.' },
});
function getRequestLightningAddress(request) {
    return getOptionalLightningAddress(request.get('x-speed-lightning-address') ??
        request.body?.lightningAddress ??
        request.body?.p_add ??
        request.query.lightningAddress ??
        request.query.p_add);
}
app.use('/api', (request, response, next) => {
    if (!isProduction || request.path === '/health' || request.path === '/game/config' || request.path === '/webhooks/speed/payments' || request.path.startsWith('/admin/')) {
        next();
        return;
    }
    const requestedAccountId = getAccountId(request.body?.accountId ?? request.query.accountId ?? request.query.playerId);
    const lightningAddress = getRequestLightningAddress(request);
    if (!requestedAccountId || !lightningAddress) {
        response.status(401).json(badRequest('Authenticated Speed Wallet account required.'));
        return;
    }
    next();
});
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    next();
});
function pingKeepaliveTarget(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), keepaliveTimeoutMs);
    return fetch(url, {
        method: 'GET',
        signal: controller.signal,
        headers: {
            'User-Agent': 'moles-keepalive/1.0',
        },
    })
        .then(async (response) => {
        if (!response.ok) {
            throw new Error(`Ping failed with status ${response.status} for ${url}`);
        }
        return undefined;
    })
        .catch((error) => {
        console.warn(`Keepalive ping failed for ${url}:`, error instanceof Error ? error.message : error);
    })
        .finally(() => {
        clearTimeout(timer);
    });
}
async function runKeepaliveCheck() {
    const targets = keepaliveUrls.length > 0 ? keepaliveUrls : [`http://localhost:${port}/api/health`];
    for (const url of targets) {
        await pingKeepaliveTarget(url);
    }
}
if (Number.isFinite(keepaliveIntervalMinutes) && keepaliveIntervalMinutes > 0) {
    node_cron_1.default.schedule(`*/${Math.max(1, Math.floor(keepaliveIntervalMinutes))} * * * *`, async () => {
        console.log('Running keepalive ping check...');
        await runKeepaliveCheck();
    });
}
function badRequest(message) {
    return {
        error: message,
    };
}
const ADMIN_SESSION_COOKIE = 'moles_admin';
const ADMIN_SESSION_SECONDS = 8 * 60 * 60;
function safeSecretEquals(expected, provided) {
    const expectedBytes = Buffer.from(expected);
    const providedBytes = Buffer.from(provided);
    return expectedBytes.length === providedBytes.length && (0, crypto_1.timingSafeEqual)(expectedBytes, providedBytes);
}
function adminSessionSignature(expiresAt, secret) {
    return (0, crypto_1.createHmac)('sha256', secret).update(expiresAt).digest('hex');
}
function isAuthorizedAuditAdmin(request) {
    const expected = process.env.AUDIT_ADMIN_TOKEN?.trim();
    if (!expected || expected.length < 32)
        return false;
    const authorization = request.get('authorization') ?? '';
    const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
    if (bearer && safeSecretEquals(expected, bearer))
        return true;
    const cookie = (request.headers.cookie ?? '').split(';').map((part) => part.trim())
        .find((part) => part.startsWith(`${ADMIN_SESSION_COOKIE}=`));
    const sessionValue = cookie?.slice(ADMIN_SESSION_COOKIE.length + 1) ?? '';
    const [expiresAt, signature] = sessionValue.split('.');
    if (!expiresAt || !signature || !Number.isInteger(Number(expiresAt)) || Number(expiresAt) <= Math.floor(Date.now() / 1000)) {
        return false;
    }
    return safeSecretEquals(adminSessionSignature(expiresAt, expected), signature);
}
function isValidSpeedWebhookSecret(provided) {
    return Boolean(speedWebhookSecret && provided && safeSecretEquals(speedWebhookSecret, provided));
}
function getAccountId(value) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        return null;
    }
    return value.trim();
}
function getOptionalString(value) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        return null;
    }
    return value.trim();
}
function getOptionalLightningAddress(value) {
    const lightningAddress = getOptionalString(value);
    if (!lightningAddress) {
        return null;
    }
    return (0, speed_1.formatLightningAddress)(lightningAddress);
}
function getOptionalNumber(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === 'string' && value.trim().length > 0) {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}
function getSpeedContext(input) {
    const accountId = getAccountId(input.accountId);
    if (!accountId) {
        return null;
    }
    return {
        accountId,
        lightningAddress: getOptionalLightningAddress(input.lightningAddress ?? input.pAdd),
        lang: getOptionalString(input.lang),
        balanceBtc: getOptionalNumber(input.balBtc),
        balanceUsdt: getOptionalNumber(input.balUsdt),
    };
}
function getWebhookObject(payload) {
    return payload.data?.object ?? payload;
}
function getPublicRoundState(round) {
    const lastReveal = round.revealedHistory[round.revealedHistory.length - 1] ?? null;
    return {
        id: round.id,
        playerId: round.playerId,
        betAmount: round.betAmount,
        moleCount: round.moleCount,
        stage: round.stage,
        currentRound: round.currentRound,
        hitCount: round.hitCount,
        multiplier: round.multiplier,
        payout: round.payout,
        maxRounds: (0, game_1.getMaxRounds)(),
        holeCount: (0, game_1.getHoleCount)(),
        lastReveal,
        createdAt: round.createdAt,
        updatedAt: round.updatedAt,
    };
}
app.get('/api/health', (_request, response) => {
    response.json({
        ok: true,
        service: 'moles-backend',
        paymentsRail: 'speed-wallet',
        persistentLedger: Boolean(process.env.TURSO_DATABASE_URL && process.env.TURSO_AUTH_TOKEN)
            || (process.env.RENDER !== 'true')
            || Boolean(process.env.LEDGER_DB_PATH && !process.env.LEDGER_DB_PATH.startsWith('/tmp/')),
        time: new Date().toISOString(),
    });
});
app.get('/api/game/config', (_request, response) => {
    response.set('Cache-Control', 'no-store');
    const logic = (0, game_1.getGameLogicSettings)();
    response.json({
        holeCount: (0, game_1.getHoleCount)(),
        maxRounds: (0, game_1.getMaxRounds)(),
        multiplierTable: (0, game_1.getMultiplierTable)(),
        logicMode: logic.mode,
        rtpTarget: logic.rtpTarget,
        productionOddsActive: process.env.NODE_ENV === 'production',
        betSizeChanceTables: process.env.NODE_ENV === 'production' ? (0, game_1.getBetSizeChanceTables)() : undefined,
    });
});
app.get('/api/wallet/context', (request, response) => {
    const context = getSpeedContext({
        accountId: request.query.accountId ?? request.query.acct,
        lightningAddress: request.query.lightningAddress,
        pAdd: request.query.p_add,
        lang: request.query.lang,
        balBtc: request.query.bal_btc,
        balUsdt: request.query.bal_usdt,
    });
    if (!context) {
        response.status(400).json(badRequest('Speed Wallet account ID is required.'));
        return;
    }
    const wallet = (0, store_1.syncWalletContext)(context);
    response.json({
        wallet,
        transactions: (0, store_1.listTransactions)(context.accountId),
    });
});
app.post('/api/wallet/context', (request, response) => {
    const context = getSpeedContext({
        accountId: request.body.accountId ?? request.body.acct,
        lightningAddress: request.body.lightningAddress,
        pAdd: request.body.p_add,
        lang: request.body.lang,
        balBtc: request.body.bal_btc,
        balUsdt: request.body.bal_usdt,
    });
    if (!context) {
        response.status(400).json(badRequest('Speed Wallet account ID is required.'));
        return;
    }
    const wallet = (0, store_1.syncWalletContext)(context);
    response.status(201).json({
        wallet,
        transactions: (0, store_1.listTransactions)(context.accountId),
    });
});
app.post('/api/wallet/deposit-request', async (request, response) => {
    const payload = request.body;
    const accountId = getAccountId(payload.accountId);
    if (!accountId) {
        response.status(400).json(badRequest('Speed Wallet account ID is required.'));
        return;
    }
    if (typeof payload.amount !== 'number' || !Number.isSafeInteger(payload.amount) || payload.amount < 1000) {
        response.status(400).json(badRequest('Amount must be a number of at least 1,000 sats.'));
        return;
    }
    const lightningAddress = getOptionalLightningAddress(payload.lightningAddress ?? payload.p_add);
    try {
        if (lightningAddress) {
            (0, store_1.bindWalletLightningAddress)(accountId, lightningAddress);
        }
        const wallet = (0, store_1.getOrCreateWallet)(accountId, lightningAddress);
        const payment = await (0, speed_1.createSpeedDepositPayment)({
            ...payload,
            accountId,
            lightningAddress: wallet.lightningAddress ?? lightningAddress,
        });
        const speedPrompt = (0, speed_1.buildSpeedWalletPrompt)(payment, accountId, payload.amount);
        (0, store_1.appendTransaction)({
            playerId: accountId,
            accountId,
            roundId: null,
            externalId: payment.invoiceId,
            kind: 'deposit_request',
            direction: 'credit',
            status: 'pending',
            amount: payload.amount,
            currency: payload.currency ?? 'SATS',
            provider: 'speed',
            note: payload.note ?? 'Speed Wallet deposit request created',
            metadata: {
                paymentId: payment.invoiceId,
                expiresAt: payment.expiresAt ?? null,
                lightningAddress: wallet.lightningAddress ?? lightningAddress,
                purpose: 'topup',
            },
            balanceBefore: wallet.balance,
            balanceAfter: wallet.balance,
            lightningAddress: wallet.lightningAddress ?? lightningAddress,
        });
        (0, store_1.appendAuditEvent)({
            accountId,
            eventType: 'deposit.requested',
            source: 'api',
            referenceId: payment.invoiceId,
            details: { amountSats: payment.amountSats, expiresAt: payment.expiresAt ?? null },
        });
        await (0, store_1.flushLedgerMirror)();
        response.status(201).json({
            wallet,
            speedPayment: payment.raw,
            speedPrompt,
            paymentInfo: {
                invoiceId: payment.invoiceId,
                amountSats: payment.amountSats,
                lightningInvoice: payment.lightningInvoice,
                hostedInvoiceUrl: payment.hostedInvoiceUrl,
                speedInterfaceUrl: payment.speedInterfaceUrl,
                expiresAt: payment.expiresAt,
            },
        });
    }
    catch (error) {
        response.status(502).json(badRequest(error instanceof Error ? error.message : 'Unable to create Speed payment.'));
    }
});
app.get('/api/wallet/verify/:invoiceId', async (request, response) => {
    const invoiceId = getOptionalString(request.params.invoiceId);
    const accountId = getAccountId(request.query.accountId);
    if (!invoiceId) {
        response.status(400).json(badRequest('Invoice ID is required.'));
        return;
    }
    if (!accountId) {
        response.status(400).json(badRequest('Speed Wallet account ID is required.'));
        return;
    }
    try {
        const { paid, status, details } = await (0, speed_1.verifyInvoicePaidWithSpeed)(invoiceId);
        if (!paid) {
            (0, store_1.appendAuditEvent)({
                accountId,
                eventType: 'deposit.verification',
                source: 'speed-api',
                referenceId: invoiceId,
                details: { paid: false, providerStatus: status ?? 'unknown' },
            });
            await (0, store_1.flushLedgerMirror)();
            response.json({
                ok: true,
                invoiceId,
                paid: false,
                status: status ?? 'unknown',
            });
            return;
        }
        const metadata = details.metadata ?? {};
        const metadataAccountId = getOptionalString(metadata.account_id ?? metadata.Wallet_ID ?? metadata.wallet_id ?? metadata.walletId);
        if (metadataAccountId && metadataAccountId !== accountId) {
            response.status(403).json(badRequest('This invoice belongs to a different wallet.'));
            return;
        }
        const paidAmount = getOptionalNumber(metadata.Amount_SATS ?? metadata.amount_sats) ??
            getOptionalNumber(details.target_amount_paid ?? details.amount ?? details.amount_sats) ??
            0;
        if (paidAmount <= 0) {
            response.status(400).json(badRequest('Paid invoice is missing a valid amount.'));
            return;
        }
        const metadataAddress = getOptionalString(metadata.Lightning_Address ?? metadata.lightning_address);
        if (metadataAddress) {
            (0, store_1.bindWalletLightningAddress)(accountId, metadataAddress);
        }
        const { credited, wallet, balanceBefore, balanceAfter } = (0, store_1.creditProcessedTopUp)({
            invoiceId,
            accountId,
            amountSats: paidAmount,
        });
        if (credited) {
            (0, store_1.updateTransactionStatus)(invoiceId, 'deposit_request', 'confirmed');
            (0, store_1.appendTransaction)({
                playerId: accountId,
                accountId,
                roundId: null,
                externalId: invoiceId,
                kind: 'deposit_confirmed',
                direction: 'credit',
                status: 'completed',
                amount: paidAmount,
                currency: 'SATS',
                provider: 'speed',
                note: 'Speed payment verified and credited to game balance',
                metadata: metadata,
                balanceBefore,
                balanceAfter,
                lightningAddress: wallet.lightningAddress ?? null,
            });
        }
        (0, store_1.appendAuditEvent)({
            accountId,
            eventType: 'deposit.verification',
            source: 'speed-api',
            referenceId: invoiceId,
            details: { paid: true, providerStatus: status ?? 'paid', amountSats: paidAmount, credited },
        });
        await (0, store_1.flushLedgerMirror)();
        response.json({
            ok: true,
            invoiceId,
            paid: true,
            credited,
            status: status ?? 'paid',
            wallet,
        });
    }
    catch (error) {
        response.status(502).json(badRequest(error instanceof Error ? error.message : 'Unable to verify Speed payment.'));
    }
});
app.post('/api/webhooks/speed/payments', async (request, response) => {
    if (!isValidSpeedWebhookSecret(request.get('x-speed-webhook-secret'))) {
        response.status(401).json(badRequest('Webhook authentication failed.'));
        return;
    }
    const webhookObject = getWebhookObject(request.body);
    const paymentId = getOptionalString(webhookObject.id);
    const status = getOptionalString(webhookObject.status);
    const metadata = webhookObject.metadata ?? {};
    const accountId = getOptionalString(metadata.account_id);
    const paidAmount = getOptionalNumber(webhookObject.target_amount_paid ?? webhookObject.amount);
    if (!paymentId || !status) {
        response.status(400).json(badRequest('Payment webhook must include id and status.'));
        return;
    }
    if (status.toLowerCase() !== 'paid') {
        (0, store_1.updateTransactionStatus)(paymentId, 'deposit_request', 'pending');
        if (accountId) {
            (0, store_1.appendAuditEvent)({
                accountId,
                eventType: 'deposit.webhook',
                source: 'speed-webhook',
                referenceId: paymentId,
                details: { providerStatus: status, paidAmountSats: paidAmount, credited: false },
            });
        }
        await (0, store_1.flushLedgerMirror)();
        response.json({ ok: true, ignored: true });
        return;
    }
    if (!accountId || !paidAmount || paidAmount <= 0) {
        response.status(400).json(badRequest('Paid Speed payment must include account_id metadata and amount.'));
        return;
    }
    const metadataAddress = getOptionalString(metadata.lightning_address ?? metadata.Lightning_Address);
    if (metadataAddress) {
        (0, store_1.bindWalletLightningAddress)(accountId, metadataAddress);
    }
    const { credited, wallet, balanceBefore, balanceAfter } = (0, store_1.creditProcessedTopUp)({
        invoiceId: paymentId,
        accountId,
        amountSats: paidAmount,
    });
    (0, store_1.appendAuditEvent)({
        accountId,
        eventType: 'deposit.webhook',
        source: 'speed-webhook',
        referenceId: paymentId,
        details: { providerStatus: status, paidAmountSats: paidAmount, credited },
    });
    if (!credited) {
        await (0, store_1.flushLedgerMirror)();
        response.json({ ok: true, duplicate: true, wallet: (0, store_1.getOrCreateWallet)(accountId) });
        return;
    }
    (0, store_1.updateTransactionStatus)(paymentId, 'deposit_request', 'confirmed');
    (0, store_1.appendTransaction)({
        playerId: accountId,
        accountId,
        roundId: null,
        externalId: paymentId,
        kind: 'deposit_confirmed',
        direction: 'credit',
        status: 'completed',
        amount: paidAmount,
        currency: 'SATS',
        provider: 'speed',
        note: 'Speed payment confirmed and credited to game balance',
        metadata,
        balanceBefore,
        balanceAfter,
        lightningAddress: wallet.lightningAddress ?? null,
    });
    await (0, store_1.flushLedgerMirror)();
    response.json({
        ok: true,
        wallet,
    });
});
app.post('/api/game/rounds', async (request, response) => {
    const { accountId: rawAccountId, betAmount, moleCount, lightningAddress } = request.body;
    const accountId = getAccountId(rawAccountId);
    if (!accountId) {
        response.status(400).json(badRequest('Speed Wallet account ID is required.'));
        return;
    }
    if (typeof betAmount !== 'number' || !Number.isSafeInteger(betAmount) || betAmount <= 0) {
        response.status(400).json(badRequest('Bet amount must be a positive whole number of sats.'));
        return;
    }
    if (typeof moleCount !== 'number' || !Number.isInteger(moleCount) || moleCount < 1 || moleCount > 6) {
        response.status(400).json(badRequest('Mole count must be between 1 and 6.'));
        return;
    }
    const wallet = (0, store_1.getOrCreateWallet)(accountId, getOptionalLightningAddress(lightningAddress));
    const round = {
        id: (0, store_1.createRoundId)(),
        playerId: accountId,
        accountId,
        betAmount,
        moleCount,
        stage: 'awaiting-pick',
        currentRound: 1,
        hitCount: 0,
        payout: 0,
        multiplier: 0,
        revealedHistory: [],
        payoutSent: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    };
    const placement = (0, store_1.placeBet)(round);
    if (!placement.ok) {
        const status = placement.reason === 'active-round' ? 409 : 400;
        const message = placement.reason === 'active-round'
            ? 'Finish or recover your active round before placing another bet.'
            : 'Insufficient balance for this round.';
        response.status(status).json(badRequest(message));
        return;
    }
    await (0, store_1.flushLedgerMirror)();
    response.status(201).json({
        walletBalance: placement.wallet.balance,
        round: getPublicRoundState(placement.round),
    });
});
app.post('/api/game/reveal', async (request, response) => {
    const { accountId: rawAccountId, roundId, holeIndex } = request.body;
    const accountId = getAccountId(rawAccountId);
    if (!accountId) {
        response.status(400).json(badRequest('Speed Wallet account ID is required.'));
        return;
    }
    if (typeof roundId !== 'string' || roundId.trim().length === 0) {
        response.status(400).json(badRequest('Round ID is required.'));
        return;
    }
    if (typeof holeIndex !== 'number' || holeIndex < 0 || holeIndex >= (0, game_1.getHoleCount)()) {
        response.status(400).json(badRequest(`Hole index must be between 0 and ${(0, game_1.getHoleCount)() - 1}.`));
        return;
    }
    const round = (0, store_1.getRound)(roundId);
    if (!round) {
        response.status(404).json(badRequest('Round not found.'));
        return;
    }
    if (round.accountId !== accountId) {
        response.status(403).json(badRequest('This round belongs to a different wallet.'));
        return;
    }
    if (round.stage !== 'awaiting-pick') {
        response.status(400).json(badRequest('This round is not waiting for a pick.'));
        return;
    }
    const hitChance = (0, game_1.getRoundHitChance)(round.moleCount, round.currentRound, round.betAmount);
    const firstBetHitGuaranteed = process.env.NODE_ENV !== 'production'
        && round.firstBet === true
        && round.currentRound === 1
        && (round.moleCount === 6
            || round.moleCount === 5
            || (round.moleCount === 4 && round.betAmount < 700)
            || (round.moleCount === 3 && round.betAmount < 300));
    const hit = firstBetHitGuaranteed || Math.random() < hitChance;
    const revealedHoles = (0, game_1.createRevealHoles)(round.moleCount, holeIndex, hit);
    round.revealedHistory.push({
        round: round.currentRound,
        selectedHole: holeIndex,
        revealedHoles,
        hit,
    });
    (0, store_1.appendAuditEvent)({
        accountId,
        eventType: 'round.pick',
        source: 'game',
        referenceId: round.id,
        details: {
            roundNumber: round.currentRound,
            selectedHole: holeIndex,
            revealedHoles,
            hit,
            hitChance,
            guaranteedFirstPick: firstBetHitGuaranteed,
        },
    });
    if (!hit) {
        const lossSettlement = (0, store_1.settleRoundLoss)(round, holeIndex);
        if (!lossSettlement.settled) {
            response.status(409).json(badRequest('This round has already been settled.'));
            return;
        }
        await (0, store_1.flushLedgerMirror)();
        response.json({
            hit: false,
            walletBalance: lossSettlement.wallet.balance,
            round: getPublicRoundState(lossSettlement.round),
        });
        return;
    }
    round.hitCount += 1;
    round.multiplier = (0, game_1.getMultiplier)(round.moleCount, round.hitCount);
    round.payout = Math.floor(round.betAmount * round.multiplier);
    if (round.hitCount >= (0, game_1.getMaxRounds)()) {
        const settlement = (0, store_1.settleRoundPayout)(round, 'max-win');
        if (!settlement.settled) {
            response.status(409).json(badRequest('This round has already been settled.'));
            return;
        }
        await (0, store_1.flushLedgerMirror)();
        response.json({
            hit: true,
            walletBalance: settlement.wallet.balance,
            round: getPublicRoundState(settlement.round),
        });
        return;
    }
    round.currentRound += 1;
    round.stage = 'awaiting-pick';
    (0, store_1.saveRound)(round);
    await (0, store_1.flushLedgerMirror)();
    response.json({
        hit: true,
        walletBalance: (0, store_1.getOrCreateWallet)(round.accountId).balance,
        round: getPublicRoundState(round),
    });
});
app.post('/api/game/cashout', async (request, response) => {
    const { accountId: rawAccountId, roundId } = request.body;
    const accountId = getAccountId(rawAccountId);
    if (!accountId) {
        response.status(400).json(badRequest('Speed Wallet account ID is required.'));
        return;
    }
    if (typeof roundId !== 'string' || roundId.trim().length === 0) {
        response.status(400).json(badRequest('Round ID is required.'));
        return;
    }
    const round = (0, store_1.getRound)(roundId);
    if (!round) {
        response.status(404).json(badRequest('Round not found.'));
        return;
    }
    if (round.accountId !== accountId) {
        response.status(403).json(badRequest('This round belongs to a different wallet.'));
        return;
    }
    if (round.stage !== 'awaiting-pick' || round.hitCount === 0) {
        response.status(400).json(badRequest('This round cannot be cashed out right now.'));
        return;
    }
    const settlement = (0, store_1.settleRoundPayout)(round, 'cashout');
    if (!settlement.settled) {
        response.status(409).json(badRequest('This round has already been settled.'));
        return;
    }
    await (0, store_1.flushLedgerMirror)();
    response.json({
        walletBalance: settlement.wallet.balance,
        round: getPublicRoundState(settlement.round),
    });
});
app.get('/api/game/history', (request, response) => {
    const accountId = getAccountId(request.query.accountId ?? request.query.playerId);
    if (!accountId) {
        response.status(400).json(badRequest('Speed Wallet account ID is required.'));
        return;
    }
    response.json({
        wallet: (0, store_1.getOrCreateWallet)(accountId),
        rounds: (0, store_1.listHistory)(accountId),
        transactions: (0, store_1.listTransactions)(accountId),
    });
});
app.post('/api/admin/session', adminLoginRateLimit, (request, response) => {
    const expected = process.env.AUDIT_ADMIN_TOKEN?.trim();
    if (!expected || expected.length < 32) {
        response.status(503).json(badRequest('Audit admin access is not configured.'));
        return;
    }
    const provided = typeof request.body?.token === 'string' ? request.body.token.trim() : '';
    if (!provided || !safeSecretEquals(expected, provided)) {
        response.status(401).json(badRequest('Invalid admin token.'));
        return;
    }
    const expiresAt = String(Math.floor(Date.now() / 1000) + ADMIN_SESSION_SECONDS);
    const signature = adminSessionSignature(expiresAt, expected);
    const sameSite = isProduction ? 'None' : 'Lax';
    const secure = isProduction ? '; Secure' : '';
    response.setHeader('Set-Cookie', `${ADMIN_SESSION_COOKIE}=${expiresAt}.${signature}; Path=/api/admin; HttpOnly; SameSite=${sameSite}; Max-Age=${ADMIN_SESSION_SECONDS}${secure}`);
    response.json({ authenticated: true, expiresAt: Number(expiresAt) });
});
app.get('/api/admin/session', (request, response) => {
    response.json({ authenticated: isAuthorizedAuditAdmin(request) });
});
app.post('/api/admin/logout', (_request, response) => {
    const sameSite = isProduction ? 'None' : 'Lax';
    const secure = isProduction ? '; Secure' : '';
    response.setHeader('Set-Cookie', `${ADMIN_SESSION_COOKIE}=; Path=/api/admin; HttpOnly; SameSite=${sameSite}; Max-Age=0${secure}`);
    response.json({ authenticated: false });
});
app.get('/api/admin/audit', (request, response) => {
    if ((process.env.AUDIT_ADMIN_TOKEN?.trim().length ?? 0) < 32) {
        response.status(503).json(badRequest('Audit admin access is not configured.'));
        return;
    }
    if (!isAuthorizedAuditAdmin(request)) {
        response.status(401).json(badRequest('Admin authorization required.'));
        return;
    }
    const lightningAddress = getOptionalLightningAddress(request.query.lightningAddress);
    if (!lightningAddress) {
        response.status(400).json(badRequest('A valid Lightning address is required.'));
        return;
    }
    const accounts = (0, store_1.findAccountsByLightningAddress)(lightningAddress);
    if (accounts.length === 0) {
        response.status(404).json(badRequest('No wallet matches that Lightning address.'));
        return;
    }
    response.json({
        matches: accounts.map((match) => ({
            account: match,
            audit: (0, store_1.getAccountAudit)(match.accountId),
        })),
    });
});
app.get('/api/admin/audit/:accountId', (request, response) => {
    if ((process.env.AUDIT_ADMIN_TOKEN?.trim().length ?? 0) < 32) {
        response.status(503).json(badRequest('Audit admin access is not configured.'));
        return;
    }
    if (!isAuthorizedAuditAdmin(request)) {
        response.status(401).json(badRequest('Admin authorization required.'));
        return;
    }
    const accountId = getAccountId(request.params.accountId);
    if (!accountId) {
        response.status(400).json(badRequest('A valid account ID is required.'));
        return;
    }
    response.json((0, store_1.getAccountAudit)(accountId));
});
app.get('/api/game/active-round', (request, response) => {
    const accountId = getAccountId(request.query.accountId ?? request.query.playerId);
    if (!accountId) {
        response.status(400).json(badRequest('Speed Wallet account ID is required.'));
        return;
    }
    const round = (0, store_1.getLatestActiveRound)(accountId);
    response.json({
        walletBalance: (0, store_1.getOrCreateWallet)(accountId).balance,
        round: round ? getPublicRoundState(round) : null,
    });
});
async function handleWithdraw(request, response) {
    const { accountId: rawAccountId, amount, lightningAddress: rawLightningAddress, note } = request.body;
    const accountId = getAccountId(rawAccountId);
    if (!accountId) {
        response.status(400).json(badRequest('Speed Wallet account ID is required.'));
        return;
    }
    const normalizedLightningAddress = getOptionalLightningAddress(rawLightningAddress);
    const wallet = (0, store_1.getOrCreateWallet)(accountId, normalizedLightningAddress);
    const lightningAddress = normalizedLightningAddress ?? wallet.lightningAddress;
    if (!lightningAddress || !(0, speed_1.isLightningAddress)(lightningAddress)) {
        response.status(400).json(badRequest('A valid Speed Wallet Lightning address is required.'));
        return;
    }
    try {
        (0, store_1.bindWalletLightningAddress)(accountId, lightningAddress);
    }
    catch (error) {
        response.status(400).json(badRequest(error instanceof Error ? error.message : 'Lightning address mismatch.'));
        return;
    }
    if (wallet.pendingWithdrawal) {
        response.status(400).json(badRequest('Withdrawal already in progress.'));
        return;
    }
    const withdrawAmount = getOptionalNumber(amount) ?? wallet.balance;
    if (!withdrawAmount || !Number.isSafeInteger(withdrawAmount) || withdrawAmount <= 0) {
        response.status(400).json(badRequest('Withdrawal amount must be a positive whole number of sats.'));
        return;
    }
    if (wallet.balance < withdrawAmount) {
        response.status(400).json(badRequest('Withdrawal unavailable. App balance is too low to process this payout.'));
        return;
    }
    const balanceBefore = wallet.balance;
    (0, store_1.updateWalletBalance)(accountId, balanceBefore - withdrawAmount);
    (0, store_1.setWalletHold)(accountId, withdrawAmount);
    (0, store_1.setPendingWithdrawal)(accountId, {
        withdrawalId: `wd_${Date.now()}_${accountId.slice(0, 8)}`,
        amountSats: withdrawAmount,
        requestedAt: new Date().toISOString(),
        reason: 'manual_withdraw',
    });
    const pendingWithdrawalTransaction = (0, store_1.appendTransaction)({
        playerId: accountId,
        accountId,
        roundId: null,
        externalId: null,
        kind: 'withdrawal',
        direction: 'debit',
        status: 'pending',
        amount: withdrawAmount,
        currency: 'SATS',
        provider: 'speed',
        note: getOptionalString(note) ?? 'Speed Wallet withdrawal requested',
        metadata: {
            recipient: (0, speed_1.formatLightningAddress)(lightningAddress),
            reason: 'manual_withdraw',
        },
        balanceBefore: balanceBefore,
        balanceAfter: Math.max(0, balanceBefore - withdrawAmount),
        lightningAddress: (0, speed_1.formatLightningAddress)(lightningAddress),
    });
    (0, store_1.appendAuditEvent)({
        accountId,
        eventType: 'withdrawal.requested',
        source: 'api',
        referenceId: pendingWithdrawalTransaction.id,
        details: { amountSats: withdrawAmount, destination: (0, speed_1.formatLightningAddress)(lightningAddress) },
    });
    let payout;
    try {
        await (0, store_1.flushLedgerMirror)();
        payout = await (0, speed_1.createSpeedInstantSend)({
            amount: withdrawAmount,
            lightningAddress,
            note: getOptionalString(note) ?? 'Moles withdrawal',
        });
    }
    catch (error) {
        (0, store_1.rollbackFailedWithdrawal)(accountId, withdrawAmount, pendingWithdrawalTransaction.id);
        (0, store_1.appendAuditEvent)({
            accountId,
            eventType: 'withdrawal.failed',
            source: 'speed-api',
            referenceId: pendingWithdrawalTransaction.id,
            details: {
                amountSats: withdrawAmount,
                errorType: error instanceof Error ? error.name : 'UnknownError',
                errorMessage: error instanceof Error ? error.message : 'Unknown withdrawal error',
            },
        });
        await (0, store_1.flushLedgerMirror)().catch((syncError) => {
            console.error('Failed to sync withdrawal rollback to Turso:', syncError);
        });
        response.status(502).json(badRequest(error instanceof Error ? error.message : 'Unable to create Speed payout.'));
        return;
    }
    (0, store_1.appendAuditEvent)({
        accountId,
        eventType: 'withdrawal.provider_result',
        source: 'speed-api',
        referenceId: payout.id,
        details: { amountSats: withdrawAmount, providerStatus: payout.status ?? 'accepted' },
    });
    (0, store_1.setWalletHold)(accountId, 0);
    (0, store_1.setPendingWithdrawal)(accountId, null);
    const completedWallet = (0, store_1.getOrCreateWallet)(accountId);
    (0, store_1.appendTransaction)({
        playerId: accountId,
        accountId,
        roundId: null,
        externalId: payout.id,
        kind: 'withdrawal',
        direction: 'debit',
        status: payout.status?.toLowerCase() === 'paid' ? 'completed' : 'confirmed',
        amount: withdrawAmount,
        currency: 'SATS',
        provider: 'speed',
        note: getOptionalString(note) ?? 'Speed Wallet withdrawal sent',
        metadata: {
            withdrawMethod: payout.withdraw_method ?? 'lightning',
            withdrawRequest: payout.withdraw_request ?? (0, speed_1.formatLightningAddress)(lightningAddress),
            reason: 'manual_withdraw',
        },
        balanceBefore: balanceBefore,
        balanceAfter: completedWallet.balance,
        lightningAddress: (0, speed_1.formatLightningAddress)(lightningAddress),
    });
    try {
        await (0, store_1.flushLedgerMirror)();
    }
    catch (error) {
        console.error('Speed accepted withdrawal but Turso sync failed:', error);
    }
    response.status(201).json({ wallet: completedWallet, payout });
}
app.post('/api/wallet/withdraw', handleWithdraw);
app.post('/api/payouts', handleWithdraw);
app.use((error, _request, response, _next) => {
    console.error(error);
    response.status(500).json({
        error: 'Internal server error.',
    });
});
const ledgerBackupPath = process.env.LEDGER_BACKUP_PATH?.trim()
    ? process.env.LEDGER_BACKUP_PATH.trim()
    : process.env.RENDER === 'true' && process.env.LEDGER_DB_PATH?.startsWith('/var/data/')
        ? '/var/data/backups/ledger-latest.json'
        : null;
function createLedgerBackup() {
    if (!ledgerBackupPath)
        return;
    try {
        (0, store_1.exportLedgerSnapshot)(ledgerBackupPath);
    }
    catch (error) {
        console.warn('Unable to create ledger snapshot:', error instanceof Error ? error.message : error);
    }
}
createLedgerBackup();
if (ledgerBackupPath) {
    node_cron_1.default.schedule('0 3 * * *', createLedgerBackup);
}
async function startServer() {
    const mirrorMode = await (0, store_mirror_1.initializeLedgerMirror)();
    console.log(`Ledger mode: ${mirrorMode}`);
    const server = app.listen(port, () => {
        console.log(`Moles backend running on http://localhost:${port}`);
    });
    const shutdown = (signal) => {
        console.log(`Received ${signal}; flushing ledger before shutdown.`);
        server.close(() => {
            void (async () => {
                try {
                    await (0, store_1.flushLedgerMirror)();
                    await (0, store_mirror_1.closeLedgerMirror)();
                    (0, store_1.closeStore)();
                    process.exit(0);
                }
                catch (error) {
                    console.error('Unable to flush ledger during shutdown:', error);
                    process.exit(1);
                }
            })();
        });
    };
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
}
startServer().catch((error) => {
    console.error('Failed to initialize ledger mirror:', error);
    process.exit(1);
});
