/**
 * Pure display logic for the Inbox tab of the Gmail dialog: the latest e-mails of the Gmail
 * INBOX (read live by gmailInbox()) with what the intake made of each one.
 * No UI5 dependencies, so it is unit-tested in Node (test/unit/gmail-inbox-logic.test.js).
 */
sap.ui.define([], function () {
    "use strict";

    /** Latest e-mails read from the Gmail INBOX. */
    const PAGE_SIZE = 50;

    /** Function call (relative to the service root) that reads the inbox live from Gmail. */
    const QUERY = "gmailInbox(max=" + PAGE_SIZE + ")";

    /** Filter categories of the monitor (key -> label). */
    const CATEGORIES = [
        { key: "ALL", text: "All" },
        { key: "CREATED", text: "Order Created" },
        { key: "ATTENTION", text: "Needs Attention" },
        { key: "IN_PROGRESS", text: "In Progress" },
        { key: "IGNORED", text: "Ignored" }
    ];

    // severity: higher = worse; the e-mail shows its worst attachment
    const RANK = { Success: 1, Information: 2, None: 2, Warning: 3, Error: 4 };

    /** Result of one attachment: {text, state, category, orderId}. */
    function attachmentResult(att) {
        const order = att.inboundOrder;
        if (att.status === "REJECTED") {
            return { text: "Rejected: " + (att.errorMessage || "not a valid PO file"), state: "Error", category: "ATTENTION", orderId: null };
        }
        if (att.status === "FAILED") {
            return { text: "Failed (attempt " + (att.attempts || 1) + "): " + (att.errorMessage || "unknown error"), state: "Warning", category: "ATTENTION", orderId: null };
        }
        if (att.status !== "PROCESSED" || !order) {
            return { text: "Not processed", state: "None", category: "IN_PROGRESS", orderId: null };
        }
        const po = order.customerPoNumber ? "PO " + order.customerPoNumber : "PO";
        switch (order.status) {
            case "CREATED":
                return { text: po + " → Sales order " + (order.salesOrderNumber || "created"), state: "Success", category: "CREATED", orderId: order.ID };
            case "NEEDS_REVIEW":
                return { text: po + " needs review", state: "Warning", category: "ATTENTION", orderId: order.ID };
            case "FAILED":
                return { text: po + " failed", state: "Error", category: "ATTENTION", orderId: order.ID };
            case "VALIDATED":
                return { text: po + " validated, not yet posted to SAP", state: "Warning", category: "ATTENTION", orderId: order.ID };
            default:
                return { text: po + " is being processed", state: "Information", category: "IN_PROGRESS", orderId: order.ID };
        }
    }

    /** Overall result of an e-mail from its message status and attachment results. */
    function messageResult(msg, results) {
        switch (msg.status) {
            case "IGNORED":
                return { text: "Ignored", detail: msg.ignoreReason || "", state: "None", category: "IGNORED" };
            case "FAILED":
                return { text: "Failed", detail: msg.lastError || "Could not be processed after " + (msg.attempts || 0) + " attempt(s).", state: "Error", category: "ATTENTION" };
            case "RETRY":
                return { text: "Retrying", detail: "Attempt " + (msg.attempts || 0) + (msg.lastError ? ": " + msg.lastError : ""), state: "Warning", category: "ATTENTION" };
            case "PROCESSING":
                return { text: "Processing", detail: "", state: "Information", category: "IN_PROGRESS" };
            // not handled by the intake (yet)
            case "NOT_PROCESSED":
                return { text: "Not processed yet", detail: "Picked up by the next check (or use Check Gmail Now).", state: "Information", category: "IN_PROGRESS" };
            case "BEFORE_CONNECT":
                return { text: "Not imported", detail: "Received before Gmail was connected.", state: "None", category: "IGNORED" };
            case "NO_PO_ATTACHMENT":
                return { text: "Not a PO e-mail", detail: "No PDF, XLSX or CSV attachment.", state: "None", category: "IGNORED" };
            default:
                break;
        }
        if (!results.length) {
            return { text: "Completed", detail: "", state: "None", category: "IN_PROGRESS" };
        }
        const worst = results.reduce(function (a, b) { return (RANK[b.state] || 0) > (RANK[a.state] || 0) ? b : a; });
        if (results.length === 1) {
            return { text: worst.state === "Success" ? "Order created" : worst.state === "Error" ? "Failed" : worst.state === "Warning" ? "Needs attention" : "In progress",
                detail: "", state: worst.state, category: worst.category };
        }
        const created = results.filter(function (r) { return r.category === "CREATED"; }).length;
        const attention = results.filter(function (r) { return r.category === "ATTENTION"; }).length;
        const parts = [results.length + " POs"];
        if (created) {
            parts.push(created + " created");
        }
        if (attention) {
            parts.push(attention + " need attention");
        }
        return { text: parts.join(", "), detail: "", state: worst.state, category: attention ? "ATTENTION" : worst.category };
    }

    /**
     * One display row per e-mail.
     * @param {object} msg EmailMessages row with expanded attachments / inboundOrder
     * @param {function(string):string} formatDateTime ISO timestamp -> display text
     */
    function toRow(msg, formatDateTime) {
        const attachments = (msg.attachments || []).map(function (att) {
            const r = attachmentResult(att);
            return {
                fileName: att.fileName || "(no name)",
                resultText: r.text,
                state: r.state,
                orderId: r.orderId,
                customerPo: att.inboundOrder && att.inboundOrder.customerPoNumber || ""
            };
        });
        const results = (msg.attachments || []).map(attachmentResult);
        const result = messageResult(msg, results);
        const received = msg.receivedAt || msg.createdAt;
        const orderIds = attachments.map(function (a) { return a.orderId; }).filter(Boolean);
        return {
            ID: msg.ID,
            sender: msg.sender || "–",
            subject: msg.subject || "(no subject)",
            receivedAt: received || "",
            receivedText: received ? formatDateTime(received) : "–",
            resultText: result.text,
            resultDetail: result.detail,
            state: result.state,
            category: result.category,
            fileNames: msg.fileNames || "",
            // manual recovery: retry an e-mail the intake gave up on / process an ignored one without keyword
            canRetry: msg.status === "FAILED",
            canProcessAnyway: msg.status === "IGNORED" && msg.supportedAttachments > 0,
            gmailUrl: msg.gmailUrl || "",
            attachments: attachments,
            hasAttachments: attachments.length > 0,
            // a row opens its order directly when there is exactly one
            singleOrderId: orderIds.length === 1 ? orderIds[0] : null
        };
    }

    /** Rows of one category whose sender, subject, file name or PO number contains the search text. */
    function filterRows(rows, category, search) {
        const needle = String(search || "").trim().toLowerCase();
        return (rows || []).filter(function (row) {
            if (category && category !== "ALL" && row.category !== category) {
                return false;
            }
            if (!needle) {
                return true;
            }
            const haystack = [row.sender, row.subject].concat(row.attachments.map(function (a) { return a.fileName + " " + a.customerPo; }))
                .join(" ").toLowerCase();
            return haystack.indexOf(needle) !== -1;
        });
    }

    /** Number of rows per category key (ALL included). */
    function countByCategory(rows) {
        const counts = {};
        CATEGORIES.forEach(function (c) { counts[c.key] = 0; });
        (rows || []).forEach(function (row) {
            counts.ALL++;
            counts[row.category] = (counts[row.category] || 0) + 1;
        });
        return counts;
    }

    return {
        PAGE_SIZE: PAGE_SIZE,
        QUERY: QUERY,
        CATEGORIES: CATEGORIES,
        attachmentResult: attachmentResult,
        toRow: toRow,
        filterRows: filterRows,
        countByCategory: countByCategory
    };
});
