import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import cds from '@sap/cds';
import { getNotificationConfig, configProblems, addressOf, allowSendingInTests } from '../../srv/lib/notifications/config.js';
import { composeFailureEmail, composeIntakeProblemEmail, formatUtc } from '../../srv/lib/notifications/failure-email.js';
import { composeUnderReviewEmail, customerFailureCategory } from '../../srv/lib/notifications/status-email.js';
import { buildMessage, encodeHeader } from '../../srv/lib/notifications/mime.js';
import { sendMail, isTransientMailError, dotStuff, SmtpError } from '../../srv/lib/notifications/smtp-client.js';
import { dedupKeyOf, customerRecipient } from '../../srv/lib/notifications/index.js';
import { startFakeSmtp, parseMail } from '../support/fake-smtp.js';

const ENV_KEYS = ['SO_FAILURE_EMAIL_ENABLED', 'SO_FAILURE_EMAIL_TO', 'SO_FAILURE_EMAIL_FROM',
    'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_REQUIRE_TLS', 'SMTP_USER', 'SMTP_PASSWORD'];

// CAP copies a local .env into process.env on first use of cds.env: load it now, so the
// variables reset below stay reset and a developer's .env cannot influence these tests.
void cds.env.po2so;

function withEnv(values) {
    for (const k of ENV_KEYS) delete process.env[k];
    Object.assign(process.env, values);
}

const ORDER = {
    ID: '11111111-2222-3333-4444-555555555555', customerId: 'ACME', soldToParty: '0010100001', customerPoNumber: 'PO-2027-0042',
    poDate: '2027-05-01', requestedDeliveryDate: '2027-05-20', source: 'UPLOAD', fileName: 'po.csv', status: 'FAILED',
};
const CUSTOMER = { customerId: 'ACME', customerName: 'ACME Industries Ltd.', soldToParty: '0010100001', salesOrganization: '1010', distributionChannel: '10', division: '00' };
const ITEMS = [
    { lineNumber: 20, customerMaterial: 'ACME-NUT-10', material: 'TG12', description: 'Hex nut', quantity: '5.000', sapUom: 'PC' },
    { lineNumber: 10, customerMaterial: 'ACME-NEW-1', material: 'TG99', description: 'New part', quantity: '3', sapUom: 'PC' },
];
const FAILURE = { failureType: 'SAP_REJECTED', messages: ['Item 10: Material TG99 does not exist'], httpStatus: 400, failedAt: '2027-05-02T08:09:10.123Z' };

describe('failure notification config', () => {
    before(() => allowSendingInTests(true));
    after(() => {
        allowSendingInTests(false);
        withEnv({});
    });

    test('under node --test sending is off unless a test opts in (a local .env cannot make tests send mail)', () => {
        withEnv({ SMTP_HOST: 'smtp.x.example', SO_FAILURE_EMAIL_FROM: 'bot@x.example', SO_FAILURE_EMAIL_ENABLED: 'true' });
        allowSendingInTests(false);
        assert.equal(getNotificationConfig().enabled, false);
        allowSendingInTests(true);
        assert.equal(getNotificationConfig().enabled, true);
    });

    test('no default recipient: without SO_FAILURE_EMAIL_TO nothing can be sent and the reason is reported; enabled, STARTTLS on 587', () => {
        withEnv({ SMTP_HOST: 'smtp.x.example', SO_FAILURE_EMAIL_FROM: 'bot@x.example' });
        const c = getNotificationConfig();
        assert.deepEqual(c.recipients, []);
        assert.deepEqual(configProblems(c), ['SO_FAILURE_EMAIL_TO is not set (there is no default internal recipient)']);
        assert.equal(c.enabled, true);
        assert.equal(c.smtp.port, 587);
        assert.equal(c.smtp.secure, false);
        assert.equal(c.smtp.requireTls, true);
    });

    test('recipients, sender and SMTP settings come from the environment', () => {
        withEnv({ SO_FAILURE_EMAIL_TO: 'a@x.example; b@x.example', SMTP_HOST: 'smtp.x.example', SMTP_SECURE: 'true', SMTP_USER: 'bot@x.example', SMTP_PASSWORD: 'pw', SO_FAILURE_EMAIL_ENABLED: 'false' });
        const c = getNotificationConfig();
        assert.deepEqual(c.recipients, ['a@x.example', 'b@x.example']);
        assert.equal(c.smtp.port, 465);
        assert.equal(c.from, 'bot@x.example', 'SMTP login is the default sender');
        assert.equal(c.enabled, false);
        assert.deepEqual(configProblems(c), []);
    });

    test('missing / invalid settings are reported without secrets', () => {
        withEnv({ SO_FAILURE_EMAIL_TO: 'not-an-address', SMTP_USER: 'login-name', SMTP_PASSWORD: '' });
        const problems = configProblems(getNotificationConfig());
        assert.ok(problems.some((p) => /SMTP_HOST/.test(p)));
        assert.ok(problems.some((p) => /SO_FAILURE_EMAIL_FROM is not set/.test(p)));
        assert.ok(problems.some((p) => /invalid address.*not-an-address/.test(p)));
        assert.ok(problems.some((p) => /SMTP_PASSWORD/.test(p)));
    });

    test('addressOf accepts "Name <addr>" and rejects header injection', () => {
        assert.equal(addressOf('PO2SO <noreply@accel4.com>'), 'noreply@accel4.com');
        assert.equal(addressOf('x@y.example'), 'x@y.example');
        assert.equal(addressOf('x@y.example\r\nBcc: evil@z.example'), null);
        assert.equal(addressOf('nobody'), null);
    });
});

describe('failure e-mail content', () => {
    test('contains customer, PO, status, SAP message, failure time and PO details', () => {
        const { subject, text, html } = composeFailureEmail({ failure: FAILURE, order: ORDER, customer: CUSTOMER, items: ITEMS });
        assert.equal(subject, '[PO2SO] Sales order creation failed: PO PO-2027-0042 - ACME Industries Ltd.');
        for (const expected of ['ACME Industries Ltd.', 'PO-2027-0042', 'FAILED - SAP rejected the sales order', 'HTTP 400',
            'Material TG99 does not exist', '2027-05-02 08:09:10 UTC', '0010100001', '1010 / 10 / 00', '2027-05-01', 'po.csv', ORDER.ID]) {
            assert.ok(text.includes(expected), `text contains ${expected}`);
            assert.ok(html.includes(expected), `html contains ${expected}`);
        }
        // items sorted by line
        assert.ok(text.indexOf('ACME-NEW-1') < text.indexOf('ACME-NUT-10'));
    });

    test('SAP unavailable: order not created but still VALIDATED', () => {
        const { text } = composeFailureEmail({ failure: { ...FAILURE, failureType: 'SAP_UNAVAILABLE', httpStatus: 502 }, order: { ...ORDER, status: 'VALIDATED' }, customer: CUSTOMER });
        assert.match(text, /NOT CREATED - SAP not reachable; the order is still VALIDATED/);
    });

    test('Gmail origin is included; document values are escaped and kept on one subject line', () => {
        const order = { ...ORDER, source: 'EMAIL', customerPoNumber: 'PO<1>\r\nBcc: x@y' };
        const { subject, html } = composeFailureEmail({
            failure: { ...FAILURE, messages: ['<script>alert(1)</script>'] }, order, customer: CUSTOMER,
            email: { sender: 'Buyer <buyer@customer.example>', subject: 'Purchase Order 42', receivedAt: '2027-05-02T07:00:00Z' },
        });
        assert.doesNotMatch(subject, /[\r\n]/);
        assert.match(html, /&lt;script&gt;/);
        assert.doesNotMatch(html, /<script>/);
        assert.match(html, /Buyer &lt;buyer@customer\.example&gt;/);
        assert.match(html, /Purchase Order 42/);
    });

    test('formatUtc', () => {
        assert.equal(formatUtc('2027-01-02T03:04:05.678Z'), '2027-01-02 03:04:05 UTC');
        assert.equal(formatUtc(null), '-');
    });
});

describe('MIME message', () => {
    test('headers, UTF-8 subject and base64 bodies round-trip', () => {
        const { raw, envelope, messageId } = buildMessage({
            from: 'PO2SO Notifications <noreply@accel4.com>', to: ['haridas.shinde@accel4.com'],
            subject: 'Sales order failed: Müller GmbH – PO 1', text: 'Grüße\n.line starting with dot', html: '<p>Grüße</p>',
            date: new Date('2027-05-02T08:09:10Z'),
        });
        assert.deepEqual(envelope, { from: 'noreply@accel4.com', to: ['haridas.shinde@accel4.com'] });
        assert.match(messageId, /^<[0-9a-f-]+@accel4\.com>$/);
        const mail = parseMail(raw);
        assert.equal(mail.headers.from, '"PO2SO Notifications" <noreply@accel4.com>');
        assert.equal(mail.headers.to, 'haridas.shinde@accel4.com');
        assert.equal(mail.headers.date, 'Sun, 02 May 2027 08:09:10 +0000');
        assert.equal(mail.subject, 'Sales order failed: Müller GmbH – PO 1');
        assert.equal(mail.text, 'Grüße\n.line starting with dot');
        assert.equal(mail.html, '<p>Grüße</p>');
        assert.ok(raw.split('\r\n').every((l) => l.length <= 998));
    });

    test('header values never contain line breaks', () => {
        assert.equal(encodeHeader('a\r\nBcc: x@y'), 'a Bcc: x@y');
        assert.throws(() => buildMessage({ from: 'x', to: ['a@b.example'], subject: '', text: '', html: '' }), /Invalid sender/);
    });

    test('dot-stuffing and CRLF', () => {
        assert.equal(dotStuff('a\n.b\r\n..c'), 'a\r\n..b\r\n...c\r\n.');
    });
});

describe('dedup key', () => {
    test('same order, type and messages -> same key; anything else -> different key', () => {
        const base = { orderId: 'o1', failureType: 'SAP_REJECTED', messages: ['Material TG99 does not exist'] };
        assert.equal(dedupKeyOf(base), dedupKeyOf({ ...base, messages: ['  Material   TG99 does not exist '] }));
        assert.notEqual(dedupKeyOf(base), dedupKeyOf({ ...base, orderId: 'o2' }));
        assert.notEqual(dedupKeyOf(base), dedupKeyOf({ ...base, failureType: 'SAP_UNAVAILABLE' }));
        assert.notEqual(dedupKeyOf(base), dedupKeyOf({ ...base, messages: ['Material TG98 does not exist'] }));
        assert.match(dedupKeyOf(base), /^[0-9a-f]{64}$/);
    });
});

describe('error classification', () => {
    test('SMTP 4xx and network errors are transient; 5xx, auth and TLS errors are not', () => {
        assert.equal(isTransientMailError(new SmtpError('x', { responseCode: 421 })), true);
        assert.equal(isTransientMailError(new SmtpError('x', { responseCode: 451 })), true);
        assert.equal(isTransientMailError(new SmtpError('x', { code: 'ECONNECTION' })), true);
        assert.equal(isTransientMailError(new SmtpError('x', { code: 'ETIMEDOUT' })), true);
        assert.equal(isTransientMailError(new SmtpError('x', { code: 'EAUTH', responseCode: 535 })), false);
        assert.equal(isTransientMailError(new SmtpError('x', { code: 'EENVELOPE', responseCode: 550 })), false);
        assert.equal(isTransientMailError(new SmtpError('x', { code: 'ETLS' })), false);
        assert.equal(isTransientMailError(new Error('bug')), false);
    });
});

describe('SMTP client (against a local fake server)', () => {
    let smtp;
    const settings = () => ({ host: '127.0.0.1', port: smtp.port, secure: false, requireTls: false, user: 'mailer@example.com', password: 'secret', timeoutMs: 5000 });
    const message = () => ({ from: 'mailer@example.com', to: ['haridas.shinde@accel4.com', 'second@accel4.com'], raw: 'Subject: t\r\n\r\nhello\r\n.dot line' });

    before(async () => { smtp = await startFakeSmtp(); });
    after(() => smtp.close());
    beforeEach(() => smtp.reset());

    test('AUTH PLAIN, envelope and dot-stuffed data', async () => {
        const { response } = await sendMail(settings(), message());
        assert.match(response, /^250 .*queued/);
        assert.equal(smtp.messages.length, 1);
        const [m] = smtp.messages;
        assert.equal(m.user, 'mailer@example.com');
        assert.equal(m.from, 'mailer@example.com');
        assert.deepEqual(m.to, ['haridas.shinde@accel4.com', 'second@accel4.com']);
        assert.equal(m.raw, 'Subject: t\r\n\r\nhello\r\n.dot line');
    });

    test('AUTH LOGIN when PLAIN is not offered', async () => {
        const loginOnly = await startFakeSmtp({ authMechanisms: 'LOGIN' });
        try {
            await sendMail({ ...settings(), port: loginOnly.port }, message());
            assert.deepEqual(loginOnly.stats.authenticated, ['mailer@example.com']);
            assert.equal(loginOnly.messages.length, 1);
        } finally {
            await loginOnly.close();
        }
    });

    test('wrong password -> EAUTH (permanent), message text has no credentials', async () => {
        const e = await sendMail({ ...settings(), password: 'wrong-secret' }, message()).then(() => null, (err) => err);
        assert.equal(e.code, 'EAUTH');
        assert.equal(e.responseCode, 535);
        assert.equal(isTransientMailError(e), false);
        assert.doesNotMatch(e.message, /wrong-secret|bWFpbGVy/);
        assert.equal(smtp.messages.length, 0);
    });

    test('rejected recipient -> EENVELOPE; 4xx on data -> transient', async () => {
        smtp.failNext('RCPT', '550 5.1.1 User unknown');
        const rcpt = await sendMail(settings(), message()).then(() => null, (err) => err);
        assert.equal(rcpt.code, 'EENVELOPE');
        assert.equal(rcpt.responseCode, 550);

        smtp.failNext('MESSAGE', '451 4.3.0 Try again later');
        const data = await sendMail(settings(), message()).then(() => null, (err) => err);
        assert.equal(data.responseCode, 451);
        assert.equal(isTransientMailError(data), true);
        assert.equal(smtp.messages.length, 0);
    });

    test('server without STARTTLS is refused unless TLS is explicitly not required', async () => {
        const e = await sendMail({ ...settings(), requireTls: true }, message()).then(() => null, (err) => err);
        assert.equal(e.code, 'ETLS');
        assert.equal(smtp.messages.length, 0);
    });

    test('server not reachable -> ECONNECTION (transient)', async () => {
        const closed = await startFakeSmtp();
        const { port } = closed;
        await closed.close();
        const e = await sendMail({ ...settings(), port }, message()).then(() => null, (err) => err);
        assert.equal(e.code, 'ECONNECTION');
        assert.equal(isTransientMailError(e), true);
    });
});

describe('Reply headers (customer e-mails)', () => {
    const base = { from: 'mailer@example.com', to: ['buyer@customer.example'], subject: 'Re: PO', text: 't', html: '<p>t</p>' };
    test('a well-formed Message-ID becomes In-Reply-To / References; Reply-To is added', () => {
        const { raw } = buildMessage({ ...base, inReplyTo: '<abc.123@mail.customer.example>', replyTo: 'Order Desk <orders@example.com>' });
        const head = parseMail(raw).headers;
        assert.equal(head['in-reply-to'], '<abc.123@mail.customer.example>');
        assert.equal(head.references, '<abc.123@mail.customer.example>');
        assert.equal(head['reply-to'], '"Order Desk" <orders@example.com>');
    });
    test('a malformed or injected Message-ID is dropped, not written into the headers', () => {
        for (const bad of ['<a@b>\r\nBcc: evil@example.com', 'no-brackets@example.com', '<a b@c>']) {
            const { raw } = buildMessage({ ...base, inReplyTo: bad });
            assert.doesNotMatch(raw, /In-Reply-To|References|Bcc|evil/);
        }
    });
    test('invalid Reply-To is rejected', () => {
        assert.throws(() => buildMessage({ ...base, replyTo: 'not an address' }), /reply-to/);
    });
});

describe('customer recipient safeguards (who gets the "under review" reply)', () => {
    const config = { customerEmails: true, from: 'Sales <haridas.shinde@accel4.com>', smtp: { user: 'haridas.shinde@accel4.com' } };
    const recipient = (sender, overrides = {}) => customerRecipient({
        order: { source: 'EMAIL', ...overrides.order },
        email: { mailbox: 'dev.sales@accel4.com', sender },
    }, { ...config, ...overrides.config });

    test('a valid external sender gets the reply, also when the customer is unknown', () => {
        assert.deepEqual(recipient('Buyer <buyer@customer.example>'), { address: 'buyer@customer.example', reason: null });
        assert.equal(recipient('Haridas Shinde <haridasshinde314@gmail.com>').address, 'haridasshinde314@gmail.com');
    });

    test('invalid addresses, our own accounts and our own domain get no reply', () => {
        assert.match(recipient('not an address').reason, /no valid sender address/);
        assert.match(recipient('x@y.example\r\nBcc: evil@z.example').reason, /no valid sender address/);
        for (const own of ['dev.sales@accel4.com', 'haridas.shinde@accel4.com', 'DEV.SALES@ACCEL4.COM']) {
            assert.match(recipient(own).reason, /own mailbox/, own);
        }
        assert.match(recipient('Colleague <dev.salesops@accel4.com>').reason, /internal address \(accel4\.com\)/);
        // a public provider is never treated as our own domain, even if one of our accounts uses it
        const gmailSender = { config: { from: 'po-desk@gmail.com', smtp: { user: 'po-desk@gmail.com' } } };
        assert.equal(recipient('buyer@gmail.com', gmailSender).address, 'buyer@gmail.com');
    });

    test('no-reply and system mailboxes get no reply', () => {
        for (const sender of ['noreply@vendor.example', 'no-reply@vendor.example', 'No_Reply+po@vendor.example', 'donotreply@vendor.example',
            'do-not-reply@vendor.example', 'mailer-daemon@vendor.example', 'postmaster@vendor.example', 'bounces@vendor.example']) {
            assert.match(recipient(sender).reason, /no-reply address/, sender);
        }
        assert.equal(recipient('noreplyhandler.team@vendor.example').reason, null, 'only whole no-reply names');
    });

    test('uploaded POs and switched-off customer e-mails: no reply', () => {
        assert.deepEqual(recipient('buyer@customer.example', { order: { source: 'UPLOAD' } }), { address: null, reason: null });
        assert.match(recipient('buyer@customer.example', { config: { customerEmails: false } }).reason, /switched off/);
    });
});

describe('customer e-mail when a PO did not become a sales order', () => {
    const email = { subject: 'Purchase Order 4500000227', receivedAt: '2026-11-30T11:54:38Z' };
    const compose = (failureType, issues = [], po = '4500000227', mail = email) =>
        composeUnderReviewEmail({ order: { customerPoNumber: po }, email: mail, signature: 'Customer Service', failureType, issues });
    const STATUS = 'Current status: Sales order not created.';
    // nothing internal may reach the customer: codes, field names, SAP / technical wording, IDs
    const INTERNAL_ONLY = ['SAP', 'HTTP', 'REQUIRED_FIELD', 'NO_ITEMS', 'INVALID_', 'DUPLICATE_PO', 'CUSTOMER_MISSING', 'MATERIAL_UNMAPPED',
        'customerPoNumber', 'customerMaterial', 'poDate', 'ECONNREFUSED', 'extraction', 'Extraction', 'retry', 'retried'];
    const assertCustomerSafe = (mail) => {
        for (const word of INTERNAL_ONLY) {
            assert.ok(!mail.text.includes(word), `text must not contain ${word}`);
            assert.ok(!mail.html.includes(word), `html must not contain ${word}`);
        }
    };

    test('categories by failure and current errors', () => {
        assert.equal(customerFailureCategory('EXTRACTION_FAILED', [{ code: 'INVALID_TEMPLATE' }]), 'UNREADABLE_FILE');
        assert.equal(customerFailureCategory('DUPLICATE_PO'), 'DUPLICATE');
        assert.equal(customerFailureCategory('SAP_DUPLICATE'), 'DUPLICATE');
        assert.equal(customerFailureCategory('NEEDS_REVIEW', [{ code: 'REQUIRED_FIELD', field: 'poDate' }, { code: 'INVALID_QUANTITY' }]), 'MISSING_INFORMATION');
        assert.equal(customerFailureCategory('NEEDS_REVIEW', [{ code: 'NO_ITEMS' }]), 'MISSING_INFORMATION');
        assert.equal(customerFailureCategory('NEEDS_REVIEW', [{ code: 'INVALID_QUANTITY' }]), 'INVALID_INFORMATION');
        assert.equal(customerFailureCategory('NEEDS_REVIEW', [{ code: 'INVALID_DELIVERY_DATE' }]), 'INVALID_INFORMATION');
        assert.equal(customerFailureCategory('NEEDS_REVIEW', [{ code: 'CUSTOMER_MISSING' }, { code: 'MATERIAL_UNMAPPED' }]), 'INTERNAL_REVIEW');
        assert.equal(customerFailureCategory('SAP_REJECTED', [{ code: 'SAP_ERROR' }]), 'NOT_ACCEPTED');
        assert.equal(customerFailureCategory('SAP_UNAVAILABLE'), 'TEMPORARY_ISSUE');
    });

    test('file could not be read: status, reason and "resend in a readable format"', () => {
        const mail = compose('EXTRACTION_FAILED', [{ code: 'INVALID_TEMPLATE' }], null, { subject: '', receivedAt: null });
        assert.equal(mail.subject, 'Update on Your Purchase Order');
        assert.match(mail.text, /^Hello,\n\nThank you for submitting your purchase order\./);
        assert.ok(mail.text.includes('We were unable to create a sales order because the attached purchase order file could not be read successfully.'));
        assert.ok(mail.text.includes(STATUS));
        assert.ok(mail.text.includes('Please check the attached file and resend your purchase order in a readable format'));
        assert.match(mail.text, /Kind regards,\nCustomer Service$/);
        assertCustomerSafe(mail);
    });

    test('duplicate: names the PO number and explains what to do', () => {
        const mail = compose('DUPLICATE_PO', [{ code: 'DUPLICATE_PO', field: 'customerPoNumber' }]);
        assert.equal(mail.subject, 'Re: Purchase Order 4500000227', 'reply in the original thread');
        assert.ok(mail.text.includes('a purchase order with the number 4500000227 has already been received from you'));
        assert.ok(mail.text.includes(STATUS));
        assert.ok(mail.text.includes('If this is a new order, please resend it with a new purchase order number.'));
        assertCustomerSafe(mail);
    });

    test('missing mandatory information: lists the missing information in plain words', () => {
        const mail = compose('NEEDS_REVIEW', [{ code: 'REQUIRED_FIELD', field: 'poDate' }, { code: 'REQUIRED_FIELD', field: 'customerMaterial' },
            { code: 'REQUIRED_FIELD', field: 'customerMaterial' }]);
        assert.ok(mail.text.includes('required information is missing from your purchase order: purchase order date, material numbers of the items.'));
        assert.ok(mail.text.includes(STATUS));
        assert.ok(mail.text.includes('Please send a corrected purchase order that includes this information.'));
        assertCustomerSafe(mail);
        assert.ok(compose('NEEDS_REVIEW', [{ code: 'NO_ITEMS' }]).text.includes('is missing from your purchase order: order items.'));
    });

    test('validation failure (quantities, dates): asks to check and correct', () => {
        const mail = compose('NEEDS_REVIEW', [{ code: 'INVALID_QUANTITY', field: 'quantity' }]);
        assert.ok(mail.text.includes('some details in your purchase order could not be accepted, for example a quantity or a delivery date'));
        assert.ok(mail.text.includes(STATUS));
        assert.ok(mail.text.includes('Please check the quantities and delivery dates'));
        assertCustomerSafe(mail);
    });

    test('issues on our side (customer / material not set up): no action asked from the customer', () => {
        const mail = compose('NEEDS_REVIEW', [{ code: 'CUSTOMER_MISSING', field: 'customerId' }, { code: 'MATERIAL_UNMAPPED', field: 'customerMaterial' }]);
        assert.ok(mail.text.includes('Your order needs to be checked by our team before a sales order can be created.'));
        assert.ok(mail.text.includes(STATUS));
        assert.ok(mail.text.includes('You do not need to resend it at this point.'));
        assertCustomerSafe(mail);
    });

    test('SAP rejection: no SAP message, team follows up', () => {
        const mail = compose('SAP_REJECTED', [{ code: 'SAP_ERROR' }]);
        assert.ok(mail.text.includes('the order could not be accepted with its current details'));
        assert.ok(mail.text.includes(STATUS));
        assert.ok(mail.text.includes('Our team is reviewing your order and will contact you if any changes are needed.'));
        assertCustomerSafe(mail);
    });

    test('SAP not reachable: temporary issue on our side, no promise of an automatic retry', () => {
        const mail = compose('SAP_UNAVAILABLE');
        assert.ok(mail.text.includes('because of a temporary technical issue on our side'));
        assert.ok(mail.text.includes(STATUS));
        assert.ok(mail.text.includes('You do not need to resend your purchase order.'));
        assertCustomerSafe(mail);
    });

    test('customer content is HTML-escaped', () => {
        const mail = compose('DUPLICATE_PO', [], 'PO-<b>1</b>');
        assert.ok(mail.html.includes('PO-&lt;b&gt;1&lt;/b&gt;'));
        assert.ok(!mail.html.includes('<b>1</b>'));
    });
});

describe('internal e-mail about Gmail intake problems', () => {
    const email = { sender: 'Buyer <buyer@customer.example>', subject: 'Purchase Order 4711', receivedAt: '2026-11-30T10:00:00Z', mailbox: 'dev.sales@accel4.com' };

    test('rejected attachment: names the file, the reason, the e-mail and the next step', () => {
        const mail = composeIntakeProblemEmail({ type: 'ATTACHMENT_REJECTED', email, reason: 'The file content is not a valid PDF.',
            attachments: [{ fileName: 'po.pdf', reason: 'The file content is not a valid PDF.' }], at: '2026-11-30T10:01:00Z', gmailMessageId: 'abc123' });
        assert.equal(mail.subject, '[PO2SO] E-mail attachment rejected: po.pdf - buyer@customer.example');
        for (const expected of ['REJECTED - no purchase order created from this attachment', 'The file content is not a valid PDF.',
            'Buyer <buyer@customer.example>', 'Purchase Order 4711', 'dev.sales@accel4.com', 'abc123', 'po.pdf', 'Next step:']) {
            assert.ok(mail.text.includes(expected), `text contains ${expected}`);
        }
    });

    test('failed e-mail: subject from the e-mail, tells to use Retry', () => {
        const mail = composeIntakeProblemEmail({ type: 'EMAIL_FAILED', email, reason: 'po.csv: HTTP 503: unavailable',
            attachments: [{ fileName: 'po.csv', reason: 'HTTP 503: unavailable' }], at: '2026-11-30T10:01:00Z', gmailMessageId: 'abc123' });
        assert.equal(mail.subject, '[PO2SO] E-mail could not be processed: Purchase Order 4711 - buyer@customer.example');
        assert.ok(mail.text.includes('FAILED - no purchase order created; the e-mail is still in Gmail'));
        assert.match(mail.text, /click Retry/);
    });

    test('sender, subject and file names are HTML-escaped; unknown sender is handled', () => {
        const mail = composeIntakeProblemEmail({ type: 'ATTACHMENT_REJECTED', email: { subject: '<script>x</script>' }, reason: '<b>bad</b>',
            attachments: [{ fileName: '<img src=x>.pdf', reason: 'r' }], at: '2026-11-30T10:01:00Z', gmailMessageId: 'id' });
        assert.ok(!mail.html.includes('<script>') && !mail.html.includes('<img src=x>') && !mail.html.includes('<b>bad</b>'));
        assert.match(mail.subject, /- unknown sender$/);
    });
});
