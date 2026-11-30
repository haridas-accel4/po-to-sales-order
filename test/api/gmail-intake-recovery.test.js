import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cds from '@sap/cds';
import { createFakeGmail, gmailError } from '../support/fake-gmail.js';
import { startFakeSmtp, parseMail } from '../support/fake-smtp.js';

// Gmail intake problems that leave no inbound order behind (rejected attachment, download failed
// after the maximum attempts), the Retry action and "Process anyway" for ignored e-mails.
// Fake Gmail in, fake SMTP out: nothing leaves the machine; SAP is the local mock.
const smtp = await startFakeSmtp({ users: { 'mailer@example.com': 'secret' } });
const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po2so-gmail-recovery-test-'));
const ENV = {
    GMAIL_CLIENT_ID: 'test-client-id.apps.googleusercontent.com',
    GMAIL_CLIENT_SECRET: 'test-client-secret',
    GMAIL_TOKEN_FILE: path.join(tokenDir, 'gmail-token.json'),
    GMAIL_AUTO_POLL_ENABLED: 'false',
    SO_FAILURE_EMAIL_TO: 'dev.salesops@accel4.com',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(smtp.port),
    SMTP_REQUIRE_TLS: 'false',
    SMTP_USER: 'mailer@example.com',
    SMTP_PASSWORD: 'secret',
    SO_FAILURE_EMAIL_FROM: 'PO2SO Notifications <mailer@example.com>',
};
const UNSET = ['SO_FAILURE_EMAIL_ENABLED', 'SMTP_SECURE', 'SO_CREATED_EMAIL_TO', 'SO_CREATED_EMAIL_ENABLED', 'PO_CUSTOMER_EMAIL_ENABLED'];
const resetEnv = () => {
    for (const k of UNSET) delete process.env[k];
    Object.assign(process.env, ENV);
};
resetEnv();

const { GET, POST } = cds.test(fileURLToPath(new URL('../..', import.meta.url)), '--in-memory', '--with-mocks');

const SRV = '/odata/v4/sales-order';
const MAILBOX = 'po-inbox@example.com';
const INTERNAL = 'dev.salesops@accel4.com';
const BUYER = 'buyer@customer.example';
const HEADER = 'CustomerPO,PODate,DeliveryDate,Line,CustomerMaterial,Description,Quantity,UoM,UnitPrice';
const csv = (po) => Buffer.from(`${HEADER}\n${po},2027-05-01,2027-05-20,10,ACME-BOLT-10,Hex bolt,10,PCS,0.25\n`);

let fake;
let notifications;

const mails = () => smtp.messages.map((m) => ({ ...m, ...parseMail(m.raw) }));
const internalAbout = (subjectPart) => mails().filter((m) => m.to.includes(INTERNAL) && m.subject.includes(subjectPart));
const check = async () => {
    const { data } = await POST(`${SRV}/checkGmailNow`, {});
    await notifications.whenIdle();
    return data;
};
const action = async (name, gmailMessageId) => {
    const { data } = await POST(`${SRV}/${name}`, { gmailMessageId });
    await notifications.whenIdle();
    return data;
};
const message = (gmailMessageId) => SELECT.one.from('po2so.EmailMessages').where({ mailbox: MAILBOX, gmailMessageId });
const ordersOf = async (gmailMessageId) => (await SELECT.from('po2so.EmailAttachments').columns('inboundOrder_ID')
    .where({ mailbox: MAILBOX, gmailMessageId, inboundOrder_ID: { '!=': null } })).map((r) => r.inboundOrder_ID);
const intakeRows = (type) => SELECT.from('po2so.FailureNotifications').where({ failureType: type });

async function expectError(promise, status) {
    try {
        await promise;
    } catch (e) {
        assert.equal(e.response?.status ?? e.status, status, JSON.stringify(e.response?.data ?? e.message));
        return e.response?.data?.error ?? e;
    }
    assert.fail(`expected HTTP ${status}`);
}

describe('Gmail intake recovery', () => {
    before(async () => {
        cds.env.po2so.gmail = { retry: { retries: 0, baseDelayMs: 1 }, maxAttempts: 2, revokeOnDisconnect: false };
        cds.env.po2so.failureNotification = { retry: { retries: 0, baseDelayMs: 1 } };
        notifications = await import('../../srv/lib/notifications/index.js');
        (await import('../../srv/lib/notifications/config.js')).allowSendingInTests(true);
        const tokens = await import('../../srv/lib/gmail/token-store.js');
        const intake = await import('../../srv/lib/gmail/intake.js');
        const clientModule = await import('../../srv/lib/gmail/gmail-client.js');
        fake = createFakeGmail({ emailAddress: MAILBOX });
        clientModule.setGmailClientFactory(() => fake.client);
        tokens.saveCredentials({ refreshToken: 'fake-refresh-token', emailAddress: MAILBOX });
        const at = new Date(Date.now() - 60_000).toISOString();
        await cds.tx(() => intake.writeSyncState({ emailAddress: MAILBOX, connectedAt: at, cursor: at, lastError: null }));
    });
    after(async () => {
        await notifications?.whenIdle();
        await smtp.close();
        fs.rmSync(tokenDir, { recursive: true, force: true });
    });
    beforeEach(async () => {
        await notifications.whenIdle();
        smtp.reset();
        resetEnv();
    });

    describe('A. attachment rejected by file validation', () => {
        let id;
        test('no inbound order; Sales Ops gets one e-mail with the e-mail details, the attachment and the reason', async () => {
            id = fake.addMessage({ subject: 'Purchase Order PO-R-1', from: `Buyer <${BUYER}>`,
                attachments: [{ fileName: 'po-r-1.pdf', mimeType: 'application/pdf', content: 'this is not a PDF' }] });
            const result = await check();
            assert.equal(result.attachmentsRejected, 1);
            assert.deepEqual(await ordersOf(id), [], 'no inbound order from an invalid file');

            const [mail] = internalAbout('E-mail attachment rejected');
            assert.ok(mail, 'internal e-mail sent');
            assert.deepEqual(mail.to, [INTERNAL]);
            assert.equal(mail.subject, `[PO2SO] E-mail attachment rejected: po-r-1.pdf - ${BUYER}`);
            for (const expected of ['REJECTED - no purchase order created', `Buyer <${BUYER}>`, 'Purchase Order PO-R-1', 'po-r-1.pdf', id, 'Next step:']) {
                assert.ok(mail.text.includes(expected), `text contains ${expected}`);
            }
            const [att] = await SELECT.from('po2so.EmailAttachments').where({ mailbox: MAILBOX, gmailMessageId: id });
            assert.ok(mail.text.includes(att.errorMessage), 'the rejection reason');
            assert.equal(mails().filter((m) => m.to.includes(BUYER)).length, 0, 'internal only');
        });

        test('visible in the Inbox tab as rejected, with the reason', async () => {
            const row = (await GET(`${SRV}/gmailInbox(max=null)`)).data.value.find((m) => m.ID === id);
            assert.equal(row.attachments[0].status, 'REJECTED');
            assert.ok(row.attachments[0].errorMessage);
        });

        test('later polls do not process it or e-mail it again', async () => {
            await check();
            assert.equal(internalAbout('E-mail attachment rejected').length, 0);
            assert.equal((await intakeRows('ATTACHMENT_REJECTED')).length, 1);
        });
    });

    describe('B. attachment download fails after the maximum attempts, then Retry', () => {
        let id;
        test('FAILED after the last attempt; one EMAIL_FAILED e-mail; the message stays in Gmail', async () => {
            id = fake.addMessage({ subject: 'Purchase Order PO-F-1', from: `Buyer <${BUYER}>`,
                attachments: [{ fileName: 'po-f-1.csv', mimeType: 'text/csv', content: csv('PO-F-1') }] });
            fake.failAttachment(id, gmailError(400, 'Bad Request'), gmailError(400, 'Bad Request'));

            await check(); // attempt 1 -> RETRY, no e-mail yet
            assert.equal((await message(id)).status, 'RETRY');
            assert.equal(internalAbout('E-mail could not be processed').length, 0);

            await check(); // attempt 2 = maximum -> FAILED
            assert.equal((await message(id)).status, 'FAILED');
            const [mail] = internalAbout('E-mail could not be processed');
            assert.equal(mail.subject, `[PO2SO] E-mail could not be processed: Purchase Order PO-F-1 - ${BUYER}`);
            for (const expected of ['FAILED - no purchase order created; the e-mail is still in Gmail', 'po-f-1.csv', 'Bad Request', 'Retry', id]) {
                assert.ok(mail.text.includes(expected), `text contains ${expected}`);
            }
            assert.deepEqual(await ordersOf(id), []);

            smtp.reset();
            await check(); // FAILED messages are not polled again: no duplicate e-mail
            assert.equal(mails().length, 0);
            assert.equal((await message(id)).status, 'FAILED');
        });

        test('Retry processes it: exactly one inbound order, message COMPLETED', async () => {
            const result = await action('retryGmailMessage', id);
            assert.equal(result.attachmentsProcessed, 1);
            assert.equal((await message(id)).status, 'COMPLETED');
            assert.equal((await ordersOf(id)).length, 1);
        });

        test('repeating Retry or polling again creates no second order and no second failure e-mail', async () => {
            const err = await expectError(POST(`${SRV}/retryGmailMessage`, { gmailMessageId: id }), 409);
            assert.equal(err.code, 'EMAIL_NOT_FAILED');
            await check();
            assert.equal((await ordersOf(id)).length, 1);
            assert.equal((await intakeRows('EMAIL_FAILED')).length, 1);
        });

        test('a retry that fails again does not e-mail the same failure twice', async () => {
            const id2 = fake.addMessage({ subject: 'Purchase Order PO-F-2', from: `Buyer <${BUYER}>`,
                attachments: [{ fileName: 'po-f-2.csv', mimeType: 'text/csv', content: csv('PO-F-2') }] });
            fake.failAttachment(id2, ...Array.from({ length: 4 }, () => gmailError(400, 'Bad Request')));
            await check();
            await check();
            assert.equal(internalAbout('PO-F-2').length, 1);

            smtp.reset();
            await action('retryGmailMessage', id2); // attempt 1 again -> RETRY
            await check(); // attempt 2 -> FAILED again
            assert.equal((await message(id2)).status, 'FAILED');
            assert.equal(internalAbout('PO-F-2').length, 0, 'already reported');
            assert.deepEqual(await ordersOf(id2), []);
        });

        test('unknown e-mail -> 404', async () => {
            assert.equal((await expectError(POST(`${SRV}/retryGmailMessage`, { gmailMessageId: 'unknown' }), 404)).code, 'EMAIL_NOT_FOUND');
        });
    });

    describe('C. e-mail ignored because it has no purchase-order keyword', () => {
        let id;
        test('ignored and visible in the Inbox tab with "Process anyway" data', async () => {
            id = fake.addMessage({ subject: 'Hello', from: `Buyer <${BUYER}>`, text: 'see attached',
                attachments: [{ fileName: 'po-i-1.csv', mimeType: 'text/csv', content: csv('PO-I-1') }] });
            await check();
            const msg = await message(id);
            assert.equal(msg.status, 'IGNORED');
            assert.match(msg.ignoreReason, /keyword/);
            assert.deepEqual(await ordersOf(id), []);
            const row = (await GET(`${SRV}/gmailInbox(max=null)`)).data.value.find((m) => m.ID === id);
            assert.equal(row.status, 'IGNORED');
            assert.equal(row.supportedAttachments, 1);
        });

        test('Process anyway runs the normal intake once (only the keyword check is skipped)', async () => {
            const result = await action('processGmailMessage', id);
            assert.equal(result.attachmentsProcessed, 1);
            const msg = await message(id);
            assert.equal(msg.status, 'COMPLETED');
            assert.equal(msg.matchedKeyword, 'processed manually');
            const [orderId] = await ordersOf(id);
            assert.equal((await GET(`${SRV}/InboundOrders(${orderId})`)).data.customerPoNumber, 'PO-I-1');

            assert.equal((await expectError(POST(`${SRV}/processGmailMessage`, { gmailMessageId: id }), 409)).code, 'EMAIL_NOT_IGNORED');
            await check();
            assert.equal((await ordersOf(id)).length, 1, 'no second order');
        });

        test('not offered for an ignored e-mail without a PDF / XLSX / CSV attachment', async () => {
            const lunch = fake.addMessage({ subject: 'Lunch', text: 'menu', attachments: [{ fileName: 'menu.png', mimeType: 'image/png', content: 'x' }] });
            await check();
            assert.equal((await message(lunch)).status, 'IGNORED');
            const err = await expectError(POST(`${SRV}/processGmailMessage`, { gmailMessageId: lunch }), 409);
            assert.equal(err.code, 'NO_SUPPORTED_ATTACHMENT');
            assert.deepEqual(await ordersOf(lunch), []);
        });

        test('existing classification is unchanged: an e-mail without keyword is still ignored automatically', async () => {
            const other = fake.addMessage({ subject: 'Greetings', text: 'see file', attachments: [{ fileName: 'x.csv', mimeType: 'text/csv', content: csv('PO-I-2') }] });
            await check();
            assert.equal((await message(other)).status, 'IGNORED');
        });
    });
});
