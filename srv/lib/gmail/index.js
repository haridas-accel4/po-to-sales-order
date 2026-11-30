import { AsyncLocalStorage } from 'node:async_hooks';
import cds from '@sap/cds';
import { getGmailConfig, isConfigured } from './config.js';
import { createGmailClient } from './gmail-client.js';
import { authorizedClient, exchangeCode, revokeToken } from './oauth.js';
import { GmailAuthError, processMessage, readSyncState, syncMailbox, writeSyncState } from './intake.js';
import { clearCredentials, loadCredentials, saveCredentials } from './token-store.js';
import { isAuthError, safeErrorMessage, withRetry } from './retry.js';
import { compileKeywords, parseMessage, selectAttachments } from './email-filter.js';

/**
 * Gmail integration facade used by the service, the OAuth routes and server.js:
 * connection (connect / status / disconnect) and polling (scheduled + "Check Gmail Now").
 */

const LOG = cds.log('gmail');

/**
 * Runs a function outside of any request context. Captured at module load (server start),
 * so a sync started from an OData action does not join that request's transaction:
 * every attachment is committed on its own.
 */
const runDetached = AsyncLocalStorage.snapshot();

let running = null;   // promise of the sync in progress (no overlapping runs)
let timer = null;
let nextPollAt = null;

export class GmailNotConnectedError extends Error {
    constructor(message = 'Gmail is not connected. Connect a Gmail account first.') {
        super(message);
        this.code = 'GMAIL_NOT_CONNECTED';
        this.status = 409;
    }
}

/** Connected = OAuth client configured and a refresh token stored. No database access. */
export function isConnected(config = getGmailConfig()) {
    return isConfigured(config) && !!loadCredentials(config);
}

function apiClient(creds, config) {
    return createGmailClient(authorizedClient(creds.refreshToken, {
        config,
        onRefreshToken: (refreshToken) => saveCredentials({ ...creds, refreshToken }, config),
    }));
}

// ---------------------------------------------------------------- connection

/** OAuth callback: exchange the code, read the mailbox address, store credentials, start at "now". */
export async function completeConnection(code, config = getGmailConfig()) {
    const tokens = await exchangeCode(code, config);
    const creds = { refreshToken: tokens.refreshToken, scope: tokens.scope };
    const { emailAddress } = await apiClient(creds, config).getProfile();
    saveCredentials({ ...creds, emailAddress }, config);
    const now = new Date().toISOString();
    // new emails only: no historical import unless a backfill is requested explicitly
    await cds.tx(() => writeSyncState({ emailAddress, connectedAt: now, cursor: now, lastError: null }));
    LOG.info(`Gmail connected: ${emailAddress}`);
    scheduleNext();
    return { emailAddress };
}

/** Clear stored credentials (and revoke the grant at Google, best effort). History is kept. */
export async function disconnect(config = getGmailConfig()) {
    const creds = loadCredentials(config);
    clearCredentials(config);
    stopPolling();
    if (creds?.refreshToken && isConfigured(config) && config.revokeOnDisconnect !== false) {
        const revoked = await revokeToken(creds.refreshToken, config);
        if (!revoked) LOG.warn('Gmail token could not be revoked at Google; local credentials were removed.');
    }
    await writeSyncState({ emailAddress: null, connectedAt: null, cursor: null, lastError: null });
    LOG.info('Gmail disconnected');
}

/** Connection, polling and processing figures for the UI. Never contains secrets. */
export async function getStatus(config = getGmailConfig()) {
    const { EmailMessages, EmailAttachments } = cds.entities('po2so');
    const creds = isConfigured(config) ? loadCredentials(config) : null;
    const state = await readSyncState();
    const count = async (entity, where) => (await SELECT.one.from(entity).columns('count(1) as n').where(where)).n;
    return {
        configured: isConfigured(config),
        connected: !!creds,
        emailAddress: creds ? (creds.emailAddress ?? state.emailAddress ?? null) : null,
        autoPollEnabled: config.autoPollEnabled,
        pollIntervalMinutes: config.pollIntervalMinutes,
        polling: !!running,
        nextPollAt: creds && config.autoPollEnabled && nextPollAt ? new Date(nextPollAt).toISOString() : null,
        connectedAt: creds ? state.connectedAt ?? null : null,
        lastCheckedAt: state.lastCheckedAt ?? null,
        lastSuccessAt: state.lastSuccessAt ?? null,
        lastError: state.lastError ?? null,
        emailsChecked: await count(EmailMessages, { status: { '!=': null } }),
        attachmentsProcessed: await count(EmailAttachments, { status: 'PROCESSED' }),
        attachmentsFailed: await count(EmailAttachments, { status: { in: ['FAILED', 'REJECTED'] } }),
        keywords: config.keywords.map((k) => (typeof k === 'string' ? k : k.term)).join(', '),
    };
}

// ---------------------------------------------------------------- live inbox (read-only)

export const INBOX_DEFAULT = 50;
export const INBOX_MAX = 100;

/**
 * The latest e-mails in the Gmail INBOX, read live from Gmail, each with what the intake
 * made of it. Read-only: nothing is processed, downloaded (attachments), labelled or marked.
 *
 * status: the intake status (COMPLETED, IGNORED, RETRY, FAILED, PROCESSING) or, for an e-mail
 * the intake has not handled: NOT_PROCESSED (picked up by the next check), BEFORE_CONNECT
 * (received before Gmail was connected; only imported with a backfill) or NO_PO_ATTACHMENT
 * (no PDF/XLSX/CSV attachment; never read by the intake).
 *
 * @param {{max?:number}} [options]
 */
export async function listInbox({ max = INBOX_DEFAULT } = {}, config = getGmailConfig()) {
    const creds = isConfigured(config) ? loadCredentials(config) : null;
    if (!creds) throw new GmailNotConnectedError();
    const limit = Math.min(Math.max(Number.isInteger(max) ? max : INBOX_DEFAULT, 1), INBOX_MAX);
    const client = apiClient(creds, config);
    const retry = config.retry;

    let messages;
    try {
        const ids = [];
        let pageToken;
        do {
            const page = await withRetry(() => client.listMessageIds('in:inbox', pageToken), retry);
            ids.push(...page.ids);
            pageToken = page.nextPageToken;
        } while (pageToken && ids.length < limit);
        messages = [];
        const wanted = ids.slice(0, limit);
        for (let i = 0; i < wanted.length; i += 10) { // 10 parallel reads at a time
            const chunk = await Promise.all(wanted.slice(i, i + 10).map((id) => withRetry(() => client.getMessage(id), retry)));
            messages.push(...chunk.map(parseMessage));
        }
    } catch (e) {
        if (isAuthError(e)) throw Object.assign(new GmailAuthError(e), { status: 409, code: 'GMAIL_RECONNECT_REQUIRED' });
        throw Object.assign(new Error(`Gmail inbox could not be read: ${safeErrorMessage(e)}`), { status: 502, code: 'GMAIL_INBOX_FAILED' });
    }

    const mailbox = creds.emailAddress ?? (await readSyncState()).emailAddress;
    const { EmailMessages } = cds.entities('po2so');
    const known = messages.length ? await SELECT.from(EmailMessages)
        .columns((m) => {
            m.gmailMessageId, m.status, m.ignoreReason, m.lastError, m.attempts, m.supportedAttachments;
            m.attachments((a) => {
                a.partId, a.fileName, a.status, a.errorMessage, a.attempts;
                a.inboundOrder((o) => { o.ID, o.status, o.customerPoNumber, o.customerId, o.salesOrderNumber; });
            });
        })
        .where({ mailbox, gmailMessageId: { in: messages.map((m) => m.id) } }) : [];
    const byId = new Map(known.map((k) => [k.gmailMessageId, k]));
    const connectedAt = Date.parse((await readSyncState()).connectedAt ?? '') || 0;

    return messages.map((m) => {
        const k = byId.get(m.id);
        const { supported } = selectAttachments(m.attachments, config.attachmentExtensions);
        let status = k?.status;
        if (!status) {
            if (!supported.length) status = 'NO_PO_ATTACHMENT';
            else if (connectedAt && Date.parse(m.receivedAt ?? '') < connectedAt) status = 'BEFORE_CONNECT';
            else status = 'NOT_PROCESSED';
        }
        const attachments = k
            ? [...(k.attachments ?? [])].sort((a, b) => String(a.partId).localeCompare(String(b.partId)))
                .map(({ partId, ...a }) => ({ ...a, inboundOrder: a.inboundOrder ?? null }))
            : supported.map((a) => ({ fileName: a.fileName, status: null, errorMessage: null, attempts: 0, inboundOrder: null }));
        return {
            ID: m.id,
            threadId: m.threadId,
            sender: m.sender,
            subject: m.subject,
            receivedAt: m.receivedAt,
            status,
            ignoreReason: k?.ignoreReason ?? null,
            supportedAttachments: k ? (k.supportedAttachments ?? 0) : supported.length,
            lastError: k?.lastError ?? null,
            attempts: k?.attempts ?? 0,
            fileNames: m.attachments.filter((a) => a.fileName && !a.inline).map((a) => a.fileName).join(', ').slice(0, 1000),
            gmailUrl: `https://mail.google.com/mail/?authuser=${encodeURIComponent(mailbox ?? '')}#all/${encodeURIComponent(m.threadId ?? m.id)}`,
            attachments: status === 'IGNORED' || status === 'NO_PO_ATTACHMENT' ? [] : attachments,
        };
    });
}

// ---------------------------------------------------------------- polling

/**
 * Run one sync now. If a sync is already running, waits for it and returns its result
 * (never two runs at the same time).
 * @param {{backfillDays?:number}} [options]
 */
export function runSync(options = {}) {
    const config = getGmailConfig();
    if (!isConnected(config)) return Promise.reject(new GmailNotConnectedError());
    if (running) return running.then((r) => ({ ...r, joined: true }));
    running = runDetached(() => doSync(options, config)).finally(() => { running = null; });
    return running;
}

async function doSync({ backfillDays = null }, config) {
    const creds = loadCredentials(config);
    if (!creds) throw new GmailNotConnectedError();
    const now = Date.now();
    try {
        const client = apiClient(creds, config);
        let mailbox = creds.emailAddress;
        if (!mailbox) {
            mailbox = (await client.getProfile()).emailAddress;
            saveCredentials({ ...creds, emailAddress: mailbox }, config);
        }
        const summary = await syncMailbox({ client, mailbox, backfillDays, now, config });
        const at = new Date().toISOString();
        await cds.tx(() => writeSyncState({
            lastCheckedAt: at,
            lastSuccessAt: at,
            lastError: summary.errors.length ? `${summary.errors.length} attachment/message error(s); last: ${summary.errors.at(-1)}`.slice(0, 1000) : null,
        }));
        LOG.info(`Gmail sync: ${summary.messagesChecked} message(s) checked, ${summary.attachmentsProcessed} attachment(s) processed, ` +
            `${summary.attachmentsRejected} rejected, ${summary.attachmentsFailed} failed`);
        return { ...summary, joined: false };
    } catch (e) {
        const message = e instanceof GmailAuthError ? e.message : `Gmail sync failed: ${safeErrorMessage(e)}`;
        LOG.error(message);
        await cds.tx(() => writeSyncState({ lastCheckedAt: new Date().toISOString(), lastError: message.slice(0, 1000) })).catch(() => {});
        // 409 (not 401) for an expired grant: the app user is authenticated, the Gmail link is not
        throw Object.assign(new Error(message), {
            code: e instanceof GmailAuthError ? 'GMAIL_RECONNECT_REQUIRED' : 'GMAIL_SYNC_FAILED',
            status: e instanceof GmailAuthError ? 409 : 502,
        });
    }
}

/** (Re)schedule the next automatic poll, if enabled and connected. */
export function scheduleNext() {
    if (timer) clearTimeout(timer);
    timer = null;
    nextPollAt = null;
    const config = getGmailConfig();
    if (!config.autoPollEnabled || !isConnected(config)) return;
    const delay = config.pollIntervalMinutes * 60 * 1000;
    nextPollAt = Date.now() + delay;
    timer = runDetached(() => setTimeout(async () => {
        try {
            await runSync();
        } catch (e) {
            if (!(e instanceof GmailNotConnectedError)) LOG.error(`Scheduled Gmail poll failed: ${e.message}`);
        } finally {
            scheduleNext();
        }
    }, delay));
    timer.unref?.();
}

/** Start automatic polling (server start). */
export function startPolling() {
    const config = getGmailConfig();
    if (!config.autoPollEnabled) {
        LOG.info('Gmail automatic polling is disabled (GMAIL_AUTO_POLL_ENABLED=false).');
        return;
    }
    if (!isConnected(config)) {
        LOG.info(isConfigured(config) ? 'Gmail not connected; polling starts after connecting.' : 'Gmail not configured; polling inactive.');
        return;
    }
    LOG.info(`Gmail polling every ${config.pollIntervalMinutes} minute(s).`);
    scheduleNext();
}

// ---------------------------------------------------------------- manual recovery

/** Thrown for a manual action that does not apply to the e-mail's current state. */
function actionError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

/**
 * Run `work(client, mailbox, config)` for one e-mail in the background context, never at the same
 * time as a poll (it waits for a running poll, and a poll started meanwhile waits for it).
 */
async function runExclusive(work, config) {
    if (running) await running.catch(() => {});
    const creds = loadCredentials(config);
    if (!creds) throw new GmailNotConnectedError();
    running = runDetached(async () => {
        try {
            const client = apiClient(creds, config);
            const mailbox = creds.emailAddress ?? (await cds.tx(() => readSyncState())).emailAddress;
            return await work(client, mailbox);
        } catch (e) {
            if (e instanceof GmailAuthError) throw Object.assign(e, { status: 409, code: 'GMAIL_RECONNECT_REQUIRED' });
            throw e;
        }
    }).finally(() => { running = null; });
    return running;
}

/** Look up a recorded e-mail of the connected mailbox; checks run outside of any request transaction. */
const recordedMessage = (gmailMessageId, config) => runDetached(() => cds.tx(async () => {
    const mailbox = loadCredentials(config)?.emailAddress ?? (await readSyncState()).emailAddress;
    const { EmailMessages } = cds.entities('po2so');
    return SELECT.one.from(EmailMessages).columns('ID', 'status', 'supportedAttachments', 'ignoreReason').where({ mailbox, gmailMessageId });
}));

const syncResult = (r) => ({
    startedAt: new Date().toISOString(), messagesChecked: 1,
    messagesIgnored: r.outcome === 'ignored' ? 1 : 0, messagesCompleted: r.outcome === 'completed' ? 1 : 0,
    messagesRetry: r.outcome === 'retry' ? 1 : 0, messagesFailed: r.outcome === 'failed' ? 1 : 0,
    attachmentsProcessed: r.processed, attachmentsRejected: r.rejected, attachmentsFailed: r.failed,
    complete: true, joined: false, errors: r.error ? [r.error] : [],
});

/**
 * Retry an e-mail the intake gave up on (FAILED after the maximum attempts): it gets a fresh
 * attempt count and is processed again right away. Attachments already processed or rejected are
 * skipped (unique per mailbox + message + part), so no inbound order is created twice.
 */
export async function retryMessage(gmailMessageId, config = getGmailConfig()) {
    if (!isConnected(config)) throw new GmailNotConnectedError();
    const msg = await recordedMessage(gmailMessageId, config);
    if (!msg) throw actionError(404, 'EMAIL_NOT_FOUND', 'This e-mail has not been handled by the intake yet; use Check Gmail Now.');
    if (msg.status !== 'FAILED') throw actionError(409, 'EMAIL_NOT_FAILED', `This e-mail has status ${msg.status}; only failed e-mails can be retried.`);
    return runExclusive(async (client, mailbox) => {
        await cds.tx(() => UPDATE(cds.entities('po2so').EmailMessages, msg.ID).with({ status: 'RETRY', attempts: 0, lastError: null }));
        LOG.info(`Gmail message ${gmailMessageId}: retry requested`);
        return syncResult(await processMessage({ client, mailbox, gmailMessageId, config: { ...config, compiledKeywords: compileKeywords(config.keywords) } }));
    }, config);
}

/**
 * "Process anyway": process an e-mail that was IGNORED only because it has no purchase-order
 * keyword, but has supported attachments (PDF / XLSX / CSV). Only the keyword check is skipped;
 * the attachments go through the normal intake (validation, extraction, notifications).
 */
export async function processIgnoredMessage(gmailMessageId, config = getGmailConfig()) {
    if (!isConnected(config)) throw new GmailNotConnectedError();
    const msg = await recordedMessage(gmailMessageId, config);
    if (!msg) throw actionError(404, 'EMAIL_NOT_FOUND', 'This e-mail has not been checked by the intake yet; use Check Gmail Now.');
    if (msg.status !== 'IGNORED') throw actionError(409, 'EMAIL_NOT_IGNORED', `This e-mail has status ${msg.status}; only ignored e-mails can be processed anyway.`);
    if (!(msg.supportedAttachments > 0)) {
        throw actionError(409, 'NO_SUPPORTED_ATTACHMENT', 'This e-mail has no PDF, XLSX or CSV attachment; there is nothing to process.');
    }
    return runExclusive(async (client, mailbox) => syncResult(await processMessage({
        client, mailbox, gmailMessageId, force: true, config: { ...config, compiledKeywords: compileKeywords(config.keywords) },
    })), config);
}

export function stopPolling() {
    if (timer) clearTimeout(timer);
    timer = null;
    nextPollAt = null;
}

/** Test hook: wait for a running sync to finish. */
export async function idle() {
    if (running) await running.catch(() => {});
}
