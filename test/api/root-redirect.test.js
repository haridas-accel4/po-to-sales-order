import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import cds from '@sap/cds';

// Opening the server root goes straight to the PO app, not CAP's welcome page.
const { axios } = cds.test(fileURLToPath(new URL('../..', import.meta.url)), '--in-memory');

describe('root URL', () => {
    test('/ redirects to the PO app', async () => {
        const res = await axios.get('/', { maxRedirects: 0, validateStatus: () => true });
        assert.equal(res.status, 302);
        assert.equal(res.headers.location, '/sales-order/webapp/index.html');
    });

    test('the PO app page is served', async () => {
        const res = await axios.get('/sales-order/webapp/index.html');
        assert.equal(res.status, 200);
    });
});
