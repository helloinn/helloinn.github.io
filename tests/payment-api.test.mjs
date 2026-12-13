import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

// Loads the real Pi payment rules file, not a copy, with the repo's own http.ts.
async function loadRules() {
    const dir = await mkdtemp(join(tmpdir(), 'taxipic-payments-'));
    for (const file of ['http', 'payments']) {
        const source = await readFile(new URL(`../server/${file}.ts`, import.meta.url), 'utf8');
        await writeFile(join(dir, `${file}.js`), stripTypeScriptTypes(source, { mode: 'transform' }));
    }
    await writeFile(join(dir, 'package.json'), '{"type":"module"}');
    const rules = await import(pathToFileURL(join(dir, 'payments.js')).href);
    return { rules, dir };
}

const payment = (overrides = {}) => ({
    identifier: 'pay_123',
    user_uid: 'pi-user-1',
    amount: 12.5,
    memo: 'Taxipic ride 3f1c9a3e',
    metadata: { dbPaymentId: 'db-1' },
    from_address: 'G...',
    to_address: 'G...',
    direction: 'user_to_app',
    network: 'Pi Testnet',
    status: {
        developer_approved: false,
        transaction_verified: false,
        developer_completed: false,
        cancelled: false,
        user_cancelled: false,
    },
    transaction: null,
    ...overrides,
});

test('pi payments: the server refuses to guess the network', async () => {
    const { rules, dir } = await loadRules();
    const saved = process.env.PI_NETWORK;
    try {
        delete process.env.PI_NETWORK;
        assert.throws(() => rules.expectedNetwork(), /PI_NETWORK/);
        process.env.PI_NETWORK = 'testnet';
        assert.equal(rules.expectedNetwork(), 'Pi Testnet');
        assert.equal(rules.isTestnet(), true);
        process.env.PI_NETWORK = 'mainnet';
        assert.equal(rules.expectedNetwork(), 'Pi Network');
        assert.equal(rules.isTestnet(), false);
        process.env.PI_NETWORK = 'whatever';
        assert.throws(() => rules.expectedNetwork(), /PI_NETWORK/);
    } finally {
        if (saved === undefined) delete process.env.PI_NETWORK;
        else process.env.PI_NETWORK = saved;
        await rm(dir, { recursive: true, force: true });
    }
});

test('pi payments: the paid amount must equal the server-side fare', async () => {
    const { rules, dir } = await loadRules();
    try {
        assert.doesNotThrow(() => rules.assertAmountMatch(payment(), 12.5));
        assert.doesNotThrow(() => rules.assertAmountMatch(payment({ amount: 12.50000001 }), 12.5));
        assert.throws(() => rules.assertAmountMatch(payment({ amount: 0.5 }), 12.5), /does not match/);
        assert.throws(() => rules.assertAmountMatch(payment({ amount: 12.6 }), 12.5), /does not match/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('pi payments: a payment from another Pi user can never be approved', async () => {
    const { rules, dir } = await loadRules();
    try {
        assert.doesNotThrow(() => rules.assertSamePayer(payment(), 'pi-user-1'));
        assert.throws(() => rules.assertSamePayer(payment(), 'pi-user-2'), /different Pi user/);
        assert.throws(() => rules.assertSamePayer(payment(), null), /not linked/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('pi payments: only user-to-app payments on the configured network are accepted', async () => {
    const { rules, dir } = await loadRules();
    try {
        assert.doesNotThrow(() => rules.assertIncomingDirection(payment()));
        assert.throws(() => rules.assertIncomingDirection(payment({ direction: 'app_to_user' })), /user-to-app/);
        assert.doesNotThrow(() => rules.assertNetwork(payment(), 'Pi Testnet'));
        assert.throws(() => rules.assertNetwork(payment({ network: 'Pi Network' }), 'Pi Testnet'), /network mismatch/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('pi payments: cancelled or already completed payments are refused', async () => {
    const { rules, dir } = await loadRules();
    try {
        assert.doesNotThrow(() => rules.assertNotDead(payment()));
        assert.throws(() => rules.assertNotDead(payment({ status: { ...payment().status, cancelled: true } })), /cancelled/);
        assert.throws(() => rules.assertNotDead(payment({ status: { ...payment().status, user_cancelled: true } })), /cancelled/);
        assert.throws(() => rules.assertNotDead(payment({ status: { ...payment().status, developer_completed: true } })), /already completed/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('pi payments: completion needs a verified on-chain transaction with the same txid', async () => {
    const { rules, dir } = await loadRules();
    try {
        assert.throws(() => rules.assertTransactionVerified(payment(), 'abc'), /no blockchain transaction/);
        const unverified = payment({ transaction: { txid: 'abc', verified: false, _link: '' } });
        assert.throws(() => rules.assertTransactionVerified(unverified, 'abc'), /not verified/);
        const wrongId = payment({ transaction: { txid: 'abc', verified: true, _link: '' } });
        assert.throws(() => rules.assertTransactionVerified(wrongId, 'def'), /does not match/);
        assert.doesNotThrow(() => rules.assertTransactionVerified(wrongId, 'abc'));
        const viaStatus = payment({
            transaction: { txid: 'abc', verified: false, _link: '' },
            status: { ...payment().status, transaction_verified: true },
        });
        assert.doesNotThrow(() => rules.assertTransactionVerified(viaStatus, 'abc'));
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('pi payments: amounts are sent to Pi in a form it accepts', async () => {
    const { rules, dir } = await loadRules();
    try {
        assert.equal(rules.payableAmount(12.5), '12.5');
        assert.equal(rules.payableAmount(3), '3');
        assert.equal(rules.payableAmount(0.1 + 0.2), '0.3');
        assert.equal(rules.payableAmount(1.23456789), '1.2345679');
        assert.throws(() => rules.payableAmount(0), /greater than zero/);
        assert.throws(() => rules.payableAmount(-2), /greater than zero/);
        assert.throws(() => rules.payableAmount(Number.NaN), /greater than zero/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('pi payments: a correct testnet payment passes every check at once', async () => {
    const { rules, dir } = await loadRules();
    const saved = process.env.PI_NETWORK;
    try {
        process.env.PI_NETWORK = 'testnet';
        assert.doesNotThrow(() =>
            rules.assertPaymentMatchesOrder(payment(), { amountPi: 12.5, piUid: 'pi-user-1' }),
        );
        assert.throws(
            () => rules.assertPaymentMatchesOrder(payment({ amount: 1 }), { amountPi: 12.5, piUid: 'pi-user-1' }),
            /does not match/,
        );
        assert.equal(rules.rideMemo('3f1c9a3e-1b2c-4d5e-8f90-1a2b3c4d5e6f'), 'Taxipic ride 3f1c9a3e');
    } finally {
        if (saved === undefined) delete process.env.PI_NETWORK;
        else process.env.PI_NETWORK = saved;
        await rm(dir, { recursive: true, force: true });
    }
});
