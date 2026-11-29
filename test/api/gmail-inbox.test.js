import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cds from '@sap/cds';
import { createFakeGmail, gmailError } from '../support/fake-gmail.js';

// gmailInbox(): live, read-only view of the Gmail INBOX. Gmail is an in-memory fake.
const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po2so-gmail-inbox-test-'));
Object.assign(process.env, {
    GMAIL_CLIENT_ID: 'test-client-id.apps.googleusercontent.com',
    GMAIL_CLIENT_SECRET: 'test-client-secret',
    GMAIL_TOKEN_FILE: path.join(tokenDir, 'gmail-token.json'),
    GMAIL_AUTO_POLL_ENABLED: 'false',
});

const { GET, POST } = cds.test(fileURLToPath(new URL('../..', import.meta.url)), '--in-memory');

const SRV = '/odata/v4/sales-order';
const MAILBOX = 'po-inbox@example.com';
const HEADER = 'CustomerPO,PODate,DeliveryDate,Line,CustomerMaterial,Description,Quantity,UoM,UnitPrice';
const csv = (po) => Buffer.from(`${HEADER}\n${po},2027-05-01,2027-05-20,10,ACME-BOLT-10,Hex bolt,10,PCS,0.25\n`);

async function expectError(promise, status) {
    try {
        await promise;
    } catch (e) {
        assert.equal(e.response?.status ?? e.status, status, JSON.stringify(e.response?.data ?? e.message));
        return e.response?.data?.error ?? e;
    }
    assert.fail(`expected HTTP ${status}`);
}

const inbox = async (max) => (await GET(`${SRV}/gmailInbox(max=${max ?? 'null'})`)).data.value;
const bySubject = (rows, subject) => rows.find((r) => r.subject === subject);

describe('Gmail Inbox (live)', () => {
    let fake;
    const connectedAt = Date.now() - 60 * 60 * 1000;

    before(async () => {
        cds.env.po2so.autoPost = false;
        cds.env.po2so.gmail = { retry: { retries: 1, baseDelayMs: 1 }, maxAttempts: 3, revokeOnDisconnect: false };
    });
    after(() => fs.rmSync(tokenDir, { recursive: true, force: true }));

    test('not connected: 409', async () => {
        const err = await expectError(GET(`${SRV}/gmailInbox(max=null)`), 409);
        assert.equal(err.code, 'GMAIL_NOT_CONNECTED');
    });

    test('lists inbox mail with its intake status, newest first; reading processes nothing', async () => {
        const tokens = await import('../../srv/lib/gmail/token-store.js');
        const intake = await import('../../srv/lib/gmail/intake.js');
        const clientModule = await import('../../srv/lib/gmail/gmail-client.js');
        fake = createFakeGmail({ emailAddress: MAILBOX });
        clientModule.setGmailClientFactory(() => fake.client);
        tokens.saveCredentials({ refreshToken: 'fake-refresh-token', emailAddress: MAILBOX });
        const at = new Date(connectedAt).toISOString();
        await cds.tx(() => intake.writeSyncState({ emailAddress: MAILBOX, connectedAt: at, cursor: at, lastError: null }));

        const attach = (name) => [{ fileName: name, mimeType: 'text/csv', content: csv(name) }];
        fake.addMessage({ subject: 'Purchase Order OLD', receivedAt: connectedAt - 86_400_000, attachments: attach('old.csv') });
        fake.addMessage({ subject: 'Purchase Order NEW', receivedAt: Date.now() - 4000, attachments: attach('new.csv') });
        fake.addMessage({ subject: 'Hello there', receivedAt: Date.now() - 3000, text: 'see file', attachments: attach('nokw.csv') });
        fake.addMessage({ subject: 'Lunch PO?', receivedAt: Date.now() - 2000, text: 'no file', attachments: [{ fileName: 'photo.png', mimeType: 'image/png', content: 'x' }] });

        const before = await inbox();
        assert.deepEqual(before.map((r) => r.subject), ['Lunch PO?', 'Hello there', 'Purchase Order NEW', 'Purchase Order OLD']);
        assert.equal(bySubject(before, 'Purchase Order NEW').status, 'NOT_PROCESSED');
        assert.deepEqual(bySubject(before, 'Purchase Order NEW').attachments.map((a) => [a.fileName, a.status]), [['new.csv', null]]);
        assert.equal(bySubject(before, 'Purchase Order OLD').status, 'BEFORE_CONNECT');
        assert.equal(bySubject(before, 'Lunch PO?').status, 'NO_PO_ATTACHMENT');
        assert.equal(bySubject(before, 'Lunch PO?').fileNames, 'photo.png');
        assert.match(bySubject(before, 'Lunch PO?').gmailUrl, /^https:\/\/mail\.google\.com\/mail\/\?authuser=po-inbox%40example\.com#all\//);
        assert.equal(fake.calls.attachment, 0, 'listing never downloads attachments');
        const { InboundOrders } = cds.entities('po2so');
        assert.equal((await SELECT.from(InboundOrders)).length, 0, 'listing never processes mail');

        // the existing intake runs unchanged; the inbox then shows its results
        await POST(`${SRV}/checkGmailNow`, {});
        const after = await inbox();
        const processed = bySubject(after, 'Purchase Order NEW');
        assert.equal(processed.status, 'COMPLETED');
        assert.equal(processed.attachments[0].status, 'PROCESSED');
        assert.ok(processed.attachments[0].inboundOrder.ID);
        assert.equal(processed.attachments[0].inboundOrder.customerPoNumber, 'new.csv');
        const ignored = bySubject(after, 'Hello there');
        assert.equal(ignored.status, 'IGNORED');
        assert.match(ignored.ignoreReason, /keyword/);
        assert.deepEqual(ignored.attachments, []);
        assert.equal(bySubject(after, 'Purchase Order OLD').status, 'BEFORE_CONNECT');
    });

    test('max limits the number of e-mails and is validated', async () => {
        assert.equal((await inbox(2)).length, 2);
        await expectError(GET(`${SRV}/gmailInbox(max=0)`), 400);
        await expectError(GET(`${SRV}/gmailInbox(max=101)`), 400);
    });

    test('Gmail errors: expired grant -> 409, outage -> 502', async () => {
        fake.failList(gmailError(401, 'invalid_grant'));
        assert.equal((await expectError(GET(`${SRV}/gmailInbox(max=null)`), 409)).code, 'GMAIL_RECONNECT_REQUIRED');
        fake.failList(gmailError(400, 'Bad Request'));
        assert.equal((await expectError(GET(`${SRV}/gmailInbox(max=null)`), 502)).code, 'GMAIL_INBOX_FAILED');
    });
});
