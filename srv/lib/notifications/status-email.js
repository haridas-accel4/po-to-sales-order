import { addressOf } from './config.js';
import { escapeHtml, formatUtc, gridTable, kvTable, oneLine, orDash, padRows } from './failure-email.js';

/**
 * Content of the status e-mails that are not internal exceptions. Pure functions: no I/O.
 *
 *   composeCreatedEmail()       internal: "sales order created" for an e-mailed PO
 *   composeUnderReviewEmail()   customer: "your PO did not become a sales order: why, status, next step"
 *   composeConfirmationEmail()  customer: "your PO was entered as sales order N"
 *
 * Customer e-mails reply in the thread of the customer's PO e-mail and contain only what the
 * customer sent plus our sales order number: no prices (SAP pricing may differ from the PO),
 * no SAP / validation messages, no internal IDs.
 */

const FOOTER_INTERNAL = 'This is an automated message from PO-to-Sales-Order.';
const BODY_STYLE = 'font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1d2d3e';

const qty = (value) => (value === null || value === undefined ? '-' : String(Number(value)));
const sortItems = (items) => [...items].sort((a, b) => a.lineNumber - b.lineNumber);

/** "Re: <original subject>" keeps the reply in the customer's thread; a fallback if there was none. */
export function replySubject(email, fallback) {
    const original = oneLine(email?.subject);
    if (!original) return oneLine(fallback).slice(0, 200);
    return (/^re:/i.test(original) ? original : `Re: ${original}`).slice(0, 200);
}

/**
 * @param {{order:object, customer:object|null, items?:object[], email?:object|null, createdAt:string, customerNotice:string}} input
 */
export function composeCreatedEmail({ order, customer, items = [], email = null, createdAt, customerNotice }) {
    const customerName = customer?.customerName || order.customerId || 'Unknown customer';
    const po = order.customerPoNumber || '(no PO number)';
    const so = order.salesOrderNumber || '-';
    const subject = oneLine(`[PO2SO] Sales order ${so} created: PO ${po} - ${customerName}`).slice(0, 200);

    const summary = [
        ['Customer name', customerName],
        ['Customer ID', orDash(order.customerId)],
        ['Sold-to party', orDash(order.soldToParty ?? customer?.soldToParty)],
        ['Customer PO number', po],
        ['SAP sales order', so],
        ['Sales order status', 'CREATED'],
        ['Created at', formatUtc(createdAt)],
        ['Customer confirmation', customerNotice],
    ];
    const details = [
        ['PO date', orDash(order.poDate)],
        ['Requested delivery date', orDash(order.requestedDeliveryDate)],
        ['File', orDash(order.fileName)],
        ...(email ? [['E-mail from', orDash(email.sender)], ['E-mail subject', orDash(email.subject)], ['E-mail received', formatUtc(email.receivedAt)]] : []),
        ['Inbound order ID', order.ID],
    ];
    const header = ['Line', 'Customer material', 'SAP material', 'Description', 'Quantity', 'UoM'];
    const rows = sortItems(items).map((it) => [orDash(it.lineNumber), orDash(it.customerMaterial), orDash(it.material), orDash(it.description),
        qty(it.quantity), orDash(it.sapUom ?? it.customerUom)]);

    const text = [
        `Sales order ${so} was created in SAP for an e-mailed customer purchase order.`,
        '',
        ...padRows(summary),
        '',
        'Purchase order details:',
        ...padRows(details).map((l) => `  ${l}`),
        '',
        `Items (${rows.length}):`,
        ...(rows.length ? rows.map((r) => `  ${r.map(oneLine).join(' | ')}`) : ['  -']),
        '',
        FOOTER_INTERNAL,
    ].join('\n');
    const html = [
        `<!doctype html><html><body style="${BODY_STYLE}">`,
        `<h2 style="color:#256f3a;margin:0 0 12px">Sales order ${escapeHtml(so)} created</h2>`,
        kvTable(summary),
        '<h3 style="margin:16px 0 6px">Purchase order details</h3>',
        kvTable(details),
        `<h3 style="margin:16px 0 6px">Items (${rows.length})</h3>`,
        rows.length ? gridTable(header, rows) : '<p>-</p>',
        `<p style="color:#556b82;font-size:12px">${FOOTER_INTERNAL}</p>`,
        '</body></html>',
    ].join('\n');
    return { subject, text, html };
}

const signOff = (signature) => ['', 'Kind regards,', signature];
const htmlSignOff = (signature) => `<p>Kind regards,<br>${escapeHtml(signature)}</p>`;
const htmlParagraphs = (lines) => lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('\n');

/** Readable names of PO fields reported as missing (never internal codes). */
const FIELD_NAMES = {
    customerPoNumber: 'purchase order number',
    poDate: 'purchase order date',
    lineNumber: 'item (line) numbers',
    customerMaterial: 'material numbers of the items',
    quantity: 'item quantities',
};
const MISSING_CODES = ['REQUIRED_FIELD', 'NO_ITEMS'];
const INVALID_DATA_CODES = ['INVALID_QUANTITY', 'INVALID_DELIVERY_DATE', 'INVALID_DATE', 'DUPLICATE_LINE', 'INVALID_PRICE_UNIT'];

/**
 * Customer-facing category of a failure: decides the wording only. Raw messages, codes and
 * IDs never reach the customer; the internal e-mail keeps every technical detail.
 * @param {string} failureType  notification event (EXTRACTION_FAILED, NEEDS_REVIEW, ...)
 * @param {Array<{code:string, field?:string}>} issues  current ERROR issues of the order
 */
export function customerFailureCategory(failureType, issues = []) {
    const codes = issues.map((i) => i.code);
    switch (failureType) {
        case 'EXTRACTION_FAILED': return 'UNREADABLE_FILE';
        case 'DUPLICATE_PO':
        case 'SAP_DUPLICATE': return 'DUPLICATE';
        case 'SAP_REJECTED': return 'NOT_ACCEPTED';
        case 'SAP_UNAVAILABLE': return 'TEMPORARY_ISSUE';
        case 'NEEDS_REVIEW':
            if (codes.some((c) => MISSING_CODES.includes(c))) return 'MISSING_INFORMATION';
            if (codes.some((c) => INVALID_DATA_CODES.includes(c))) return 'INVALID_INFORMATION';
            return 'INTERNAL_REVIEW'; // e.g. customer or material not yet set up on our side
        default: return 'INTERNAL_REVIEW';
    }
}

/** Reason sentence and next step per category (no promise of a retry: none is scheduled). */
function failureWording(category, { po, issues }) {
    switch (category) {
        case 'UNREADABLE_FILE': return {
            reason: 'We were unable to create a sales order because the attached purchase order file could not be read successfully.',
            next: 'Please check the attached file and resend your purchase order in a readable format (PDF, Excel or CSV). Once we receive the corrected file, we will process your request.',
        };
        case 'DUPLICATE': return {
            reason: `We did not create a sales order because a purchase order with the number ${po ?? 'stated in your document'} has already been received from you.`,
            next: 'If this is a new order, please resend it with a new purchase order number. If it is the same order, no further action is needed.',
        };
        case 'MISSING_INFORMATION': {
            const missing = [...new Set(issues.flatMap((i) => (i.code === 'NO_ITEMS' ? ['order items'] : FIELD_NAMES[i.field] ? [FIELD_NAMES[i.field]] : [])))];
            return {
                reason: `We were unable to create a sales order because required information is missing from your purchase order${missing.length ? `: ${missing.join(', ')}` : ''}.`,
                next: 'Please send a corrected purchase order that includes this information. Once we receive it, we will process your request.',
            };
        }
        case 'INVALID_INFORMATION': return {
            reason: 'We were unable to create a sales order because some details in your purchase order could not be accepted, for example a quantity or a delivery date.',
            next: 'Please check the quantities and delivery dates in your purchase order and send a corrected version, or reply to this e-mail if you have any questions.',
        };
        case 'NOT_ACCEPTED': return {
            reason: 'We were unable to create a sales order because the order could not be accepted with its current details.',
            next: 'Our team is reviewing your order and will contact you if any changes are needed. You do not need to resend it at this point.',
        };
        case 'TEMPORARY_ISSUE': return {
            reason: 'We were unable to create a sales order because of a temporary technical issue on our side.',
            next: 'Our team has been informed and will take care of it. You do not need to resend your purchase order. You will receive a confirmation with our sales order number once the order has been entered.',
        };
        default: return {
            reason: 'Your order needs to be checked by our team before a sales order can be created.',
            next: 'Our team is reviewing your order and will contact you if anything is needed. You do not need to resend it at this point.',
        };
    }
}

/**
 * Customer: the PO did not become a sales order (yet). Explains why in customer-friendly terms,
 * states the status and the next step. Sent once per e-mail (dedup in notifications/index.js).
 * @param {{order:object, email:object, signature:string, failureType?:string, issues?:object[]}} input
 */
export function composeUnderReviewEmail({ order, email, signature, failureType, issues = [] }) {
    const po = order.customerPoNumber;
    const subject = replySubject(email, `Update on Your Purchase Order${po ? ` ${po}` : ''}`);
    const received = email?.receivedAt ? ` (your e-mail of ${formatUtc(email.receivedAt)})` : '';
    const { reason, next } = failureWording(customerFailureCategory(failureType, issues), { po, issues });
    const paragraphs = [
        `Thank you for submitting your purchase order${po ? ` ${po}` : ''}${received}.`,
        reason,
        'Current status: Sales order not created.',
        next,
    ];
    const text = ['Hello,', '', paragraphs.join('\n\n'), ...signOff(signature)].join('\n');
    const html = [
        `<!doctype html><html><body style="${BODY_STYLE}">`,
        '<p>Hello,</p>',
        htmlParagraphs(paragraphs),
        htmlSignOff(signature),
        '</body></html>',
    ].join('\n');
    return { subject, text, html };
}

/**
 * @param {{order:object, items?:object[], email?:object|null, signature:string}} input
 */
export function composeConfirmationEmail({ order, items = [], email = null, signature }) {
    const po = order.customerPoNumber || '-';
    const so = order.salesOrderNumber || '-';
    const subject = replySubject(email, `Order confirmation: your PO ${po} - our sales order ${so}`);
    const intro = `Thank you for your purchase order ${po}. It has been entered as our sales order ${so}.`;
    const summary = [
        ['Your PO number', po],
        ['Your PO date', orDash(order.poDate)],
        ['Our sales order', so],
        ['Requested delivery date', orDash(order.requestedDeliveryDate)],
    ];
    // the customer's own material numbers and units, not SAP's
    const header = ['Line', 'Your material', 'Description', 'Quantity', 'Unit'];
    const rows = sortItems(items).map((it) => [orDash(it.lineNumber), orDash(it.customerMaterial), orDash(it.description),
        qty(it.quantity), orDash(it.customerUom ?? it.sapUom)]);
    const closing = 'If anything is not as expected, please reply to this e-mail.';

    const text = [
        'Hello,', '', intro, '',
        ...padRows(summary), '',
        `Items (${rows.length}):`,
        ...(rows.length ? rows.map((r) => `  ${r.map(oneLine).join(' | ')}`) : ['  -']),
        '', closing,
        ...signOff(signature),
    ].join('\n');
    const html = [
        `<!doctype html><html><body style="${BODY_STYLE}">`,
        '<p>Hello,</p>',
        `<p>${escapeHtml(intro)}</p>`,
        kvTable(summary),
        `<h3 style="margin:16px 0 6px">Items (${rows.length})</h3>`,
        rows.length ? gridTable(header, rows) : '<p>-</p>',
        `<p>${escapeHtml(closing)}</p>`,
        htmlSignOff(signature),
        '</body></html>',
    ].join('\n');
    return { subject, text, html };
}

/** The bare sender address of an e-mailed PO, or null. */
export const senderAddress = (email) => addressOf(email?.sender);
