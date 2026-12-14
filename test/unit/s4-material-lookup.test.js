import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveS4Matches } from '../../srv/lib/s4-material-lookup.js';
import { mapItems, unmappedCustomerMaterials } from '../../srv/lib/mapping.js';

const cmir = (MaterialByCustomer, Material) => ({ MaterialByCustomer, Material });
const product = (Product, IsMarkedForDeletion = false) => ({ Product, IsMarkedForDeletion });
const plain = (map) => Object.fromEntries([...map].map(([k, v]) => [k, v.material ? `${v.material}/${v.source}` : `? ${v.candidates.join(',')}`]));

describe('S/4 material match', () => {
    test('a single CMIR or the same material number is a clear match', () => {
        const result = resolveS4Matches(['C-1', 'TG11', 'C-LOWER'], [cmir('C-1', 'TG12'), cmir('c-lower ', 'TG13')], [product('TG11')]);
        assert.deepEqual(plain(result), { 'C-1': 'TG12/S4_CMIR', TG11: 'TG11/S4_MATERIAL', 'C-LOWER': 'TG13/S4_CMIR' });
    });

    test('a CMIR that confirms the same number is still a clear match', () => {
        assert.deepEqual(plain(resolveS4Matches(['TG11'], [cmir('TG11', 'TG11')], [product('TG11')])), { TG11: 'TG11/S4_CMIR' });
    });

    test('more than one candidate is not a clear match: no material, candidates listed', () => {
        const result = resolveS4Matches(['DUAL', 'TG11'],
            [cmir('DUAL', 'TG13'), cmir('DUAL', 'TG11'), cmir('TG11', 'TG14')], [product('TG11')]);
        assert.deepEqual(plain(result), { DUAL: '? TG11,TG13', TG11: '? TG14,TG11' });
    });

    test('unknown materials and products marked for deletion have no entry', () => {
        assert.deepEqual(plain(resolveS4Matches(['NOPE', 'OLD'], [], [product('OLD', true)])), {});
    });
});

describe('Material mapping with S/4 matches', () => {
    const item = (lineNumber, customerMaterial) => ({ lineNumber, customerMaterial, customerUom: 'PCS', quantity: 1 });
    const uoms = new Map([['PCS', 'PC']]);

    test('only materials without an app mapping are looked up in S/4', () => {
        const items = [item(10, 'mapped'), item(20, ' tg11 '), item(30, null)];
        assert.deepEqual(unmappedCustomerMaterials(items, new Map([['MAPPED', 'TG12']])), [' tg11 ']);
    });

    test('app mapping first, then the S/4 match; the source is recorded', () => {
        const s4Matches = new Map([
            ['MAPPED', { material: 'TG99', source: 'S4_CMIR', candidates: ['TG99'] }],
            ['TG11', { material: 'TG11', source: 'S4_MATERIAL', candidates: ['TG11'] }],
        ]);
        const { items, issues } = mapItems([item(10, 'mapped'), item(20, ' tg11 ')], new Map([['MAPPED', 'TG12']]), uoms, { s4Matches });
        assert.deepEqual(items.map((i) => [i.material, i.materialSource]), [['TG12', 'APP_MAPPING'], ['TG11', 'S4_MATERIAL']]);
        assert.deepEqual(issues, []);
    });

    test('no or no clear S/4 match -> MATERIAL_UNMAPPED asking for a mapping', () => {
        const s4Matches = new Map([['DUAL', { material: null, source: null, candidates: ['TG11', 'TG13'] }]]);
        const { items, issues } = mapItems([item(10, 'DUAL'), item(20, 'NOPE')], new Map(), uoms, { s4Matches });
        assert.deepEqual(items.map((i) => [i.material, i.materialSource]), [[null, null], [null, null]]);
        assert.deepEqual(issues.map((i) => [i.code, i.lineNumber]), [['MATERIAL_UNMAPPED', 10], ['MATERIAL_UNMAPPED', 20]]);
        assert.match(issues[0].message, /more than one SAP material in S\/4 \(TG11, TG13\)/);
        assert.match(issues[1].message, /no match in S\/4.*Add a mapping/);
    });

    test('S/4 not readable -> MATERIAL_LOOKUP_FAILED for the unmapped items only', () => {
        const { issues } = mapItems([item(10, 'mapped'), item(20, 'X')], new Map([['MAPPED', 'TG12']]), uoms, { s4Error: 'HTTP 403: no authorization' });
        assert.deepEqual(issues.map((i) => [i.code, i.lineNumber]), [['MATERIAL_LOOKUP_FAILED', 20]]);
        assert.match(issues[0].message, /\(HTTP 403: no authorization\)/);
    });
});
