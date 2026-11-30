sap.ui.define([
    "sap/ui/base/Object",
    "sap/ui/core/Fragment",
    "sap/ui/core/format/DateFormat",
    "sap/ui/model/json/JSONModel",
    "sap/ui/Device",
    "sap/m/MessageToast",
    "sap/m/MessageBox",
    "po2so/salesorder/model/gmailLogic",
    "po2so/salesorder/model/gmailInboxLogic"
], function (BaseObject, Fragment, DateFormat, JSONModel, Device, MessageToast, MessageBox, gmailLogic, gmailInboxLogic) {
    "use strict";

    const dateTimeFormat = DateFormat.getDateTimeInstance({ style: "medium" });
    const formatDateTime = function (iso) { return dateTimeFormat.format(new Date(iso)); };
    const timeFormat = DateFormat.getTimeInstance({ style: "medium" });

    /** Inbox tab: re-read Gmail this often while the tab is shown. */
    const INBOX_REFRESH_MS = 60 * 1000;
    const DIALOG_WIDTH = { settings: "36rem", inbox: "72rem" };

    async function request(url, options) {
        const response = await fetch(url, Object.assign({ headers: { "Content-Type": "application/json", Accept: "application/json" } }, options));
        const text = await response.text();
        let body;
        try {
            body = text ? JSON.parse(text) : null;
        } catch {
            body = { error: { message: text && text.length < 300 ? text : "HTTP " + response.status } };
        }
        return { ok: response.ok, status: response.status, body: body };
    }

    function errorMessage(result) {
        return (result.body && result.body.error && result.body.error.message) || ("Request failed with HTTP " + result.status + ".");
    }

    /**
     * Gmail settings dialog: connection status, connect / disconnect, "Check Gmail Now".
     * OAuth runs as a full-page redirect to /auth/gmail/connect; tokens never reach the browser.
     */
    return BaseObject.extend("po2so.salesorder.controller.GmailManager", {

        /**
         * @param {sap.ui.core.mvc.View} view
         * @param {string} serviceUrl OData service root (with trailing slash)
         * @param {{onChanged:function, openOrder:function(string)}} hooks onChanged is called after new orders may
         *        have arrived; openOrder opens an inbound order (Inbox tab)
         */
        constructor: function (view, serviceUrl, hooks) {
            BaseObject.call(this);
            this._view = view;
            this._serviceUrl = serviceUrl;
            this._hooks = hooks || {};
            this._model = new JSONModel({ status: null, view: gmailLogic.statusView(null, formatDateTime) });
            view.setModel(this._model, "gmail");

            // Inbox tab: latest e-mails read live from Gmail
            this._inboxRows = [];
            this._inboxModel = new JSONModel({
                category: "ALL", search: "", categories: [], rows: [],
                infoText: "", infoType: "Information", noDataText: "Loading…"
            });
            view.setModel(this._inboxModel, "inbox");
            this._updateInboxCategories();
        },

        open: async function () {
            if (!this._dialog) {
                this._dialog = await Fragment.load({ id: this._view.getId(), name: "po2so.salesorder.view.GmailSettings", controller: this });
                this._dialog.setStretch(Device.system.phone);
                this._view.addDependent(this._dialog);
            }
            this._dialog.open();
            await this.load();
        },

        /** Reload the connection and polling status. */
        load: async function () {
            const dialog = this._dialog && this._dialog.isOpen() ? this._dialog : null;
            if (dialog) {
                dialog.setBusy(true);
            }
            try {
                const status = await request(this._serviceUrl + "gmailStatus()", { method: "GET" });
                if (!status.ok) {
                    throw new Error(errorMessage(status));
                }
                this._setStatus(status.body);
            } catch (error) {
                MessageBox.error("The Gmail status could not be loaded.", { details: error.message || String(error) });
            } finally {
                if (dialog) {
                    dialog.setBusy(false);
                }
            }
        },

        _setStatus: function (status) {
            this._model.setProperty("/status", status);
            this._model.setProperty("/view", gmailLogic.statusView(status, formatDateTime));
        },

        onRefreshStatus: function () {
            this.load();
            if (this._isInboxShown()) {
                this.loadInbox(true);
            }
        },

        onConnect: function () {
            // full-page redirect: Google's consent screen, then back to the app (?gmail=connected)
            window.location.assign(new URL("/auth/gmail/connect", window.location.href).href);
        },

        onDisconnect: function () {
            const address = this._model.getProperty("/view/emailAddress");
            MessageBox.confirm("Disconnect " + address + "? The app stops reading this mailbox and removes its stored Gmail authorization. " +
                "Already imported purchase orders and the processing history are kept.", {
                actions: [MessageBox.Action.OK, MessageBox.Action.CANCEL],
                emphasizedAction: MessageBox.Action.CANCEL,
                onClose: async function (action) {
                    if (action !== MessageBox.Action.OK) {
                        return;
                    }
                    this._dialog.setBusy(true);
                    try {
                        const result = await request(this._serviceUrl + "disconnectGmail", { method: "POST", body: "{}" });
                        if (!result.ok) {
                            MessageBox.error(errorMessage(result));
                            return;
                        }
                        this._setStatus(result.body);
                        MessageToast.show("Gmail disconnected.");
                    } finally {
                        this._dialog.setBusy(false);
                    }
                }.bind(this)
            });
        },

        onCheckNow: async function () {
            this._dialog.setBusy(true);
            try {
                const result = await request(this._serviceUrl + "checkGmailNow", { method: "POST", body: "{}" });
                if (!result.ok) {
                    MessageBox.error(errorMessage(result), { title: "Gmail check failed" });
                } else {
                    const r = result.body;
                    const box = (r.attachmentsFailed || (r.errors && r.errors.length)) ? MessageBox.warning : MessageBox.success;
                    box(gmailLogic.syncSummary(r), {
                        title: "Check Gmail",
                        details: r.errors && r.errors.length ? r.errors.join("\n") : undefined
                    });
                    if (this._hooks.onChanged) {
                        this._hooks.onChanged();
                    }
                }
            } catch (error) {
                MessageBox.error("Gmail could not be checked.", { details: error.message || String(error) });
            } finally {
                this._dialog.setBusy(false);
            }
            await this.load();
            if (this._isInboxShown()) {
                await this.loadInbox(true);
            }
        },

        onClose: function () {
            this._dialog.close();
        },

        // ------------------------------------------------------------------ Inbox tab

        _isInboxShown: function () {
            return !!this._dialog && this._dialog.isOpen() && this._tabs().getSelectedKey() === "inbox";
        },

        _tabs: function () {
            return Fragment.byId(this._view.getId(), "gmailTabs");
        },

        onTabSelect: function () {
            const key = this._tabs().getSelectedKey();
            this._dialog.setContentWidth(DIALOG_WIDTH[key] || DIALOG_WIDTH.settings);
            if (key === "inbox") {
                this.loadInbox(true);
                this._startInboxRefresh();
            } else {
                this._stopInboxRefresh();
            }
        },

        /** Read the latest e-mails from Gmail; `showBusy` false for the silent background refresh. */
        loadInbox: async function (showBusy) {
            const table = Fragment.byId(this._view.getId(), "gmailInboxTable");
            if (showBusy && table) {
                table.setBusy(true);
            }
            try {
                const result = await request(this._serviceUrl + gmailInboxLogic.QUERY, { method: "GET" });
                if (!result.ok) {
                    throw new Error(errorMessage(result));
                }
                this._inboxRows = (result.body.value || []).map(function (m) { return gmailInboxLogic.toRow(m, formatDateTime); });
                this._inboxModel.setProperty("/infoType", "Information");
                this._inboxModel.setProperty("/infoText", "Latest " + gmailInboxLogic.PAGE_SIZE + " e-mails of the Gmail inbox, read live from Gmail. " +
                    "Updates every " + (INBOX_REFRESH_MS / 1000) + " seconds while this tab is open. Last updated " + timeFormat.format(new Date()) + ".");
            } catch (error) {
                this._inboxRows = [];
                this._inboxModel.setProperty("/infoType", "Error");
                this._inboxModel.setProperty("/infoText", "The Gmail inbox could not be read: " + (error.message || String(error)));
            } finally {
                if (table) {
                    table.setBusy(false);
                }
            }
            this._updateInboxCategories();
            this._applyInboxFilter();
        },

        _updateInboxCategories: function () {
            const counts = gmailInboxLogic.countByCategory(this._inboxRows);
            this._inboxModel.setProperty("/categories", gmailInboxLogic.CATEGORIES.map(function (c) {
                return { key: c.key, label: c.text + " (" + (counts[c.key] || 0) + ")" };
            }));
        },

        _applyInboxFilter: function () {
            const data = this._inboxModel.getData();
            this._inboxModel.setProperty("/rows", gmailInboxLogic.filterRows(this._inboxRows, data.category, data.search));
            this._inboxModel.setProperty("/noDataText", this._inboxRows.length ? "No e-mails match the selected filter." : "No e-mails.");
        },

        _startInboxRefresh: function () {
            this._stopInboxRefresh();
            this._inboxTimer = setInterval(function () {
                if (this._isInboxShown() && !document.hidden) {
                    this.loadInbox(false);
                }
            }.bind(this), INBOX_REFRESH_MS);
        },

        _stopInboxRefresh: function () {
            if (this._inboxTimer) {
                clearInterval(this._inboxTimer);
                this._inboxTimer = null;
            }
        },

        onInboxFilter: function () {
            this._applyInboxFilter();
        },

        /** Row press: open the order when the e-mail produced exactly one. */
        onInboxRowPress: function (event) {
            const row = event.getSource().getBindingContext("inbox").getObject();
            if (row.singleOrderId && this._hooks.openOrder) {
                this._hooks.openOrder(row.singleOrderId);
            }
        },

        /** Attachment link: open the order created from that attachment. */
        onInboxAttachmentPress: function (event) {
            const attachment = event.getSource().getBindingContext("inbox").getObject();
            if (attachment.orderId && this._hooks.openOrder) {
                this._hooks.openOrder(attachment.orderId);
            }
        },

        /** Retry / Process Anyway on one e-mail of the Inbox tab, then show the result and reload. */
        _runInboxAction: async function (action, row, title) {
            this._dialog.setBusy(true);
            try {
                const result = await request(this._serviceUrl + action, { method: "POST", body: JSON.stringify({ gmailMessageId: row.ID }) });
                if (!result.ok) {
                    MessageBox.error(errorMessage(result), { title: title + " failed" });
                } else {
                    MessageBox.success(gmailLogic.syncSummary(result.body), { title: title });
                    if (this._hooks.onChanged) {
                        this._hooks.onChanged();
                    }
                }
            } finally {
                this._dialog.setBusy(false);
            }
            await this.load();
            await this.loadInbox(true);
        },

        onInboxRetry: function (event) {
            return this._runInboxAction("retryGmailMessage", event.getSource().getBindingContext("inbox").getObject(), "Retry");
        },

        onInboxProcessAnyway: function (event) {
            const row = event.getSource().getBindingContext("inbox").getObject();
            MessageBox.confirm("Process the attachments of \"" + row.subject + "\" from " + row.sender + " as purchase orders? " +
                "This e-mail was ignored because it has no purchase-order keyword.", {
                title: "Process Anyway",
                actions: [MessageBox.Action.OK, MessageBox.Action.CANCEL],
                emphasizedAction: MessageBox.Action.OK,
                onClose: function (action) {
                    if (action === MessageBox.Action.OK) {
                        this._runInboxAction("processGmailMessage", row, "Process Anyway");
                    }
                }.bind(this)
            });
        },

        onAfterClose: function () {
            this._stopInboxRefresh();
        },

        /** Handle the redirect back from /auth/gmail/callback (?gmail=connected | error). */
        handleRedirect: function () {
            const params = new URLSearchParams(window.location.search);
            const outcome = params.get("gmail");
            if (!outcome) {
                return;
            }
            const message = params.get("message");
            params.delete("gmail");
            params.delete("message");
            const query = params.toString();
            window.history.replaceState(null, "", window.location.pathname + (query ? "?" + query : "") + window.location.hash);
            if (outcome === "connected") {
                MessageToast.show("Gmail connected. New purchase-order emails will be imported automatically.");
                this.open();
            } else {
                MessageBox.error(message || "Gmail could not be connected.", { title: "Gmail connection failed" });
            }
        }
    });
});
