import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadUi5Module } from '../support/load-ui5-module.js';

const logic = loadUi5Module(new URL('../../app/sales-order/webapp/model/gmailInboxLogic.js', import.meta.url));
const fmt = (iso) => `at ${iso}`;

const order = (status, extra = {}) => ({ ID: `order-${status}`, status, customerPoNumber: 'PO-1', salesOrderNumber: null, ...extra });
const att = (status, inboundOrder = null, extra = {}) => ({ fileName: 'po.pdf', status, inboundOrder, attempts: 1, errorMessage: null, ...extra });
const msg = (status, attachments = [], extra = {}) => ({
    ID: `msg-${status}`, sender: 'Buyer <buyer@acme.example>', subject: 'Purchase Order PO-1', receivedAt: '2026-11-27T10:00:00Z',
    status, attempts: 1, attachments, ...extra,
});

describe('gmailInboxLogic (UI)', () => {
    test('a created order shows the sales order number and opens the order', () => {
        const row = logic.toRow(msg('COMPLETED', [att('PROCESSED', order('CREATED', { salesOrderNumber: '1000123' }))]), fmt);
        assert.equal(row.resultText, 'Order created');
        assert.equal(row.state, 'Success');
        assert.equal(row.category, 'CREATED');
        assert.equal(row.attachments[0].resultText, 'PO PO-1 → Sales order 1000123');
        assert.equal(row.singleOrderId, 'order-CREATED');
        assert.equal(row.receivedText, 'at 2026-11-27T10:00:00Z');
    });

    test('needs review, failed, validated-not-posted and rejected files need attention', () => {
        for (const [a, state] of [
            [att('PROCESSED', order('NEEDS_REVIEW')), 'Warning'],
            [att('PROCESSED', order('FAILED')), 'Error'],
            [att('PROCESSED', order('VALIDATED')), 'Warning'],
            [att('REJECTED', null, { errorMessage: 'Not a PDF' }), 'Error'],
            [att('FAILED', null, { errorMessage: 'timeout', attempts: 2 }), 'Warning'],
        ]) {
            const row = logic.toRow(msg('COMPLETED', [a]), fmt);
            assert.equal(row.category, 'ATTENTION', JSON.stringify(a));
            assert.equal(row.state, state, JSON.stringify(a));
        }
        assert.equal(logic.attachmentResult(att('REJECTED', null, { errorMessage: 'Not a PDF' })).text, 'Rejected: Not a PDF');
        assert.equal(logic.attachmentResult(att('FAILED', null, { errorMessage: 'timeout', attempts: 2 })).text, 'Failed (attempt 2): timeout');
    });

    test('ignored, retrying, failed and processing messages', () => {
        const ignored = logic.toRow(msg('IGNORED', [], { ignoreReason: 'No purchase-order keyword in subject or body' }), fmt);
        assert.deepEqual([ignored.resultText, ignored.category, ignored.resultDetail], ['Ignored', 'IGNORED', 'No purchase-order keyword in subject or body']);
        assert.equal(ignored.hasAttachments, false);
        assert.equal(ignored.singleOrderId, null);

        const retry = logic.toRow(msg('RETRY', [], { attempts: 2, lastError: 'HTTP 503' }), fmt);
        assert.deepEqual([retry.resultText, retry.category, retry.resultDetail], ['Retrying', 'ATTENTION', 'Attempt 2: HTTP 503']);

        const failed = logic.toRow(msg('FAILED', [], { attempts: 5, lastError: null }), fmt);
        assert.equal(failed.state, 'Error');
        assert.equal(failed.resultDetail, 'Could not be processed after 5 attempt(s).');

        assert.equal(logic.toRow(msg('PROCESSING'), fmt).category, 'IN_PROGRESS');
    });

    test('live inbox: mail the intake has not handled', () => {
        const pending = logic.toRow(msg('NOT_PROCESSED', [att(null)], { fileNames: 'po.pdf', gmailUrl: 'https://mail.google.com/x' }), fmt);
        assert.deepEqual([pending.resultText, pending.category, pending.state], ['Not processed yet', 'IN_PROGRESS', 'Information']);
        assert.equal(pending.attachments[0].resultText, 'Not processed');
        assert.equal(pending.fileNames, 'po.pdf');
        assert.equal(pending.gmailUrl, 'https://mail.google.com/x');
        assert.equal(pending.singleOrderId, null);

        const old = logic.toRow(msg('BEFORE_CONNECT', [att(null)]), fmt);
        assert.deepEqual([old.resultText, old.category, old.resultDetail], ['Not imported', 'IGNORED', 'Received before Gmail was connected.']);

        const noPo = logic.toRow(msg('NO_PO_ATTACHMENT', [], { fileNames: 'photo.png' }), fmt);
        assert.deepEqual([noPo.resultText, noPo.category, noPo.resultDetail], ['Not a PO e-mail', 'IGNORED', 'No PDF, XLSX or CSV attachment.']);
        assert.equal(logic.QUERY, 'gmailInbox(max=50)');
    });

    test('several attachments: summary text, worst state, no single order to open', () => {
        const row = logic.toRow(msg('COMPLETED', [
            att('PROCESSED', order('CREATED', { ID: 'a', salesOrderNumber: '1' })),
            att('PROCESSED', order('NEEDS_REVIEW', { ID: 'b' })),
        ]), fmt);
        assert.equal(row.resultText, '2 POs, 1 created, 1 need attention');
        assert.equal(row.state, 'Warning');
        assert.equal(row.category, 'ATTENTION');
        assert.equal(row.singleOrderId, null);
        assert.deepEqual(row.attachments.map((a) => a.orderId), ['a', 'b']);
    });

    test('missing values fall back to readable text', () => {
        const row = logic.toRow({ ID: 'x', status: 'IGNORED', createdAt: '2026-11-27T09:00:00Z' }, fmt);
        assert.equal(row.sender, '–');
        assert.equal(row.subject, '(no subject)');
        assert.equal(row.receivedText, 'at 2026-11-27T09:00:00Z');
    });

    test('filter by category and search text; counts per category', () => {
        const rows = [
            logic.toRow(msg('COMPLETED', [att('PROCESSED', order('CREATED', { customerPoNumber: 'ACME-77' }))], { ID: '1' }), fmt),
            logic.toRow(msg('IGNORED', [], { ID: '2', sender: 'news@shop.example', subject: 'Newsletter' }), fmt),
            logic.toRow(msg('RETRY', [], { ID: '3' }), fmt),
        ];
        assert.deepEqual(logic.filterRows(rows, 'ALL', '').map((r) => r.ID), ['1', '2', '3']);
        assert.deepEqual(logic.filterRows(rows, 'IGNORED', '').map((r) => r.ID), ['2']);
        assert.deepEqual(logic.filterRows(rows, 'ALL', 'acme-77').map((r) => r.ID), ['1']);
        assert.deepEqual(logic.filterRows(rows, 'ALL', 'NEWSLETTER').map((r) => r.ID), ['2']);
        assert.deepEqual(logic.filterRows(rows, 'CREATED', 'newsletter'), []);
        assert.deepEqual(logic.countByCategory(rows), { ALL: 3, CREATED: 1, ATTENTION: 1, IN_PROGRESS: 0, IGNORED: 1 });
    });
});

describe('gmailInboxLogic: manual recovery actions', () => {
    const fmt = (iso) => iso;
    test('Retry only for failed e-mails; Process Anyway only for ignored e-mails with a supported attachment', () => {
        assert.deepEqual([logic.toRow({ ID: '1', status: 'FAILED' }, fmt).canRetry, logic.toRow({ ID: '1', status: 'FAILED' }, fmt).canProcessAnyway], [true, false]);
        const ignoredWithPo = logic.toRow({ ID: '2', status: 'IGNORED', supportedAttachments: 1 }, fmt);
        assert.deepEqual([ignoredWithPo.canProcessAnyway, ignoredWithPo.canRetry], [true, false]);
        assert.equal(logic.toRow({ ID: '3', status: 'IGNORED', supportedAttachments: 0 }, fmt).canProcessAnyway, false);
        for (const status of ['COMPLETED', 'RETRY', 'PROCESSING', 'NOT_PROCESSED', 'BEFORE_CONNECT', 'NO_PO_ATTACHMENT']) {
            const row = logic.toRow({ ID: '4', status, supportedAttachments: 1 }, fmt);
            assert.deepEqual([row.canRetry, row.canProcessAnyway], [false, false], status);
        }
    });
});
