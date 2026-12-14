import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import cds from '@sap/cds';

// Fresh in-memory database; API_PRODUCT_SRV / API_CUSTOMER_MATERIAL_SRV are mocked with test/data:
//   products sold in 1010/10: TG11, TG12, TG13 (TG19 marked for deletion, TG21 only in 1710)
//   CMIRs of GLOBEX (0010100002): GX-2000 -> TG12, GX-DUAL -> TG11 and TG13, TG11 -> TG14
const { GET, POST } = cds.test(fileURLToPath(new URL('../..', import.meta.url)), '--in-memory', '--with-mocks');
before(() => { cds.env.po2so.autoPost = false; });

const SRV = '/odata/v4/sales-order';
const HEADER = 'CustomerPO,PODate,DeliveryDate,Line,CustomerMaterial,Description,Quantity,UoM,UnitPrice';
const csv = (po, materials) => Buffer.from([HEADER, ...materials.map((m, i) =>
    `${po},2027-05-01,2027-05-20,${(i + 1) * 10},${m},Item,1,PCS,`)].join('\n')).toString('base64');
const upload = (customerId, po, materials) =>
    POST(`${SRV}/uploadPurchaseOrder`, { fileName: `${po}.csv`, mimeType: 'text/csv', content: csv(po, materials), customerId }).then((r) => r.data);
const order = async (ID) => (await GET(`${SRV}/InboundOrders(${ID})?$expand=items($orderby=lineNumber),issues($orderby=lineNumber)`)).data;
const revalidate = (ID) => POST(`${SRV}/InboundOrders(${ID})/revalidate`, {}).then((r) => r.data);
const sources = (o) => o.items.map((i) => [i.customerMaterial, i.material, i.materialSource]);

describe('Material found in S/4 without a mapping in the app', () => {
    let s4Down = false;
    before(async () => {
        const s4 = await cds.connect.to('API_CUSTOMER_MATERIAL_SRV');
        s4.prepend(() => s4.before('*', () => {
            if (s4Down) throw Object.assign(new Error('Error during request to remote service: connect ECONNREFUSED'), { statusCode: 502, reason: { message: 'connect ECONNREFUSED' } });
        }));
    });

    test('our material number on the PO -> used directly; app mappings still apply', async () => {
        const result = await upload('ACME', 'PO-S4-SAME', ['TG12', 'tg13 ', 'ACME-BOLT-10']);
        assert.equal(result.status, 'VALIDATED', result.errorMessage);
        assert.deepEqual(sources(await order(result.ID)), [
            ['TG12', 'TG12', 'S4_MATERIAL'], ['tg13', 'TG13', 'S4_MATERIAL'], ['ACME-BOLT-10', 'TG11', 'APP_MAPPING']]);
    });

    test('customer-material info record in S/4 -> its material', async () => {
        const result = await upload('GLOBEX', 'PO-S4-CMIR', ['GX-2000', 'gx-2000', 'GX-1000']);
        assert.equal(result.status, 'VALIDATED', result.errorMessage);
        assert.deepEqual(sources(await order(result.ID)), [
            ['GX-2000', 'TG12', 'S4_CMIR'], ['gx-2000', 'TG12', 'S4_CMIR'], ['GX-1000', 'TG11', 'APP_MAPPING']]);
    });

    test('no clear match in S/4 -> NEEDS_REVIEW, the user is asked to add a mapping', async () => {
        // GX-DUAL: two CMIRs; TG11: CMIR says TG14, but TG11 is also our material; TG19: marked for
        // deletion; TG21: not sold in 1010/10; NOPE-1: unknown. TG12 (our number, no CMIR) resolves.
        const result = await upload('GLOBEX', 'PO-S4-UNCLEAR', ['GX-DUAL', 'TG11', 'TG19', 'TG21', 'NOPE-1', 'TG12']);
        assert.equal(result.status, 'NEEDS_REVIEW');
        const o = await order(result.ID);
        assert.deepEqual(o.items.map((i) => i.material), [null, null, null, null, null, 'TG12']);
        assert.deepEqual(o.issues.map((i) => `${i.code}@${i.lineNumber}`), [10, 20, 30, 40, 50].map((l) => `MATERIAL_UNMAPPED@${l}`));
        assert.match(o.issues[0].message, /more than one SAP material in S\/4 \(TG11, TG13\).*Add a mapping/);
        assert.match(o.issues[1].message, /more than one SAP material in S\/4 \(TG14, TG11\)/);
        for (const i of o.issues.slice(2)) assert.match(i.message, /no mapping in the app and no match in S\/4.*Add a mapping/);
    });

    test('a mapping in the app wins over S/4 and resolves unclear materials', async () => {
        const result = await upload('GLOBEX', 'PO-S4-OVERRIDE', ['GX-2000', 'GX-DUAL']);
        assert.equal(result.status, 'NEEDS_REVIEW');
        await POST(`${SRV}/MaterialMappings`, { soldToParty: '0010100002', customerMaterial: 'GX-2000', material: 'TG13' });
        await POST(`${SRV}/MaterialMappings`, { soldToParty: '0010100002', customerMaterial: 'GX-DUAL', material: 'TG11' });
        assert.equal((await revalidate(result.ID)).status, 'VALIDATED');
        assert.deepEqual(sources(await order(result.ID)), [['GX-2000', 'TG13', 'APP_MAPPING'], ['GX-DUAL', 'TG11', 'APP_MAPPING']]);
    });

    test('S/4 not reachable -> NEEDS_REVIEW with MATERIAL_LOOKUP_FAILED; revalidate later -> VALIDATED', async () => {
        s4Down = true;
        let result;
        try {
            result = await upload('ACME', 'PO-S4-DOWN', ['TG12', 'ACME-NUT-10']);
        } finally {
            s4Down = false;
        }
        assert.equal(result.status, 'NEEDS_REVIEW');
        const o = await order(result.ID);
        assert.deepEqual(o.issues.map((i) => `${i.code}@${i.lineNumber}`), ['MATERIAL_LOOKUP_FAILED@10']);
        assert.match(o.issues[0].message, /S\/4 could not be checked for a matching material \(connect ECONNREFUSED\)\. Revalidate/);
        assert.deepEqual(sources(o)[1], ['ACME-NUT-10', 'TG12', 'APP_MAPPING']);

        assert.equal((await revalidate(result.ID)).status, 'VALIDATED');
        assert.deepEqual(sources(await order(result.ID))[0], ['TG12', 'TG12', 'S4_MATERIAL']);
    });

    test('a fully mapped PO does not call S/4', async () => {
        s4Down = true;
        try {
            const result = await upload('ACME', 'PO-S4-NOT-NEEDED', ['ACME-BOLT-10']);
            assert.equal(result.status, 'VALIDATED', result.errorMessage);
        } finally {
            s4Down = false;
        }
    });
});
