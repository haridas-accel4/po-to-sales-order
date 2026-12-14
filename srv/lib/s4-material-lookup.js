import cds from '@sap/cds';
import { cleanText } from './text.js';

/**
 * Finds the SAP material for customer materials that have no mapping in the app, by
 * reading the customer's S/4 data. A customer material resolves only when S/4 gives
 * exactly one answer:
 *
 *   1. a customer-material info record (CMIR) of the sold-to party in its sales area
 *      (API_CUSTOMER_MATERIAL_SRV, A_CustomerMaterial.MaterialByCustomer), or
 *   2. an SAP material with the same number, sold in the customer's sales organization
 *      and distribution channel and not marked for deletion
 *      (API_PRODUCT_SRV, A_ProductSalesDelivery).
 *
 * Several CMIRs for the same customer material, or a CMIR pointing to a different material
 * than the one with the same number, is ambiguous: nothing is chosen, a mapping in the app
 * decides. The only module that knows the field names of these two APIs.
 * Locally CAP mocks both services with test/data; in production the destination S4HC_SALES
 * (package.json) points them at the tenant.
 */

export const PRODUCT_SERVICE = 'API_PRODUCT_SRV';
export const CUSTOMER_MATERIAL_SERVICE = 'API_CUSTOMER_MATERIAL_SRV';

/** Where an item's SAP material came from (InboundItems.materialSource). */
export const MATERIAL_SOURCE = {
    APP_MAPPING: 'APP_MAPPING', // MaterialMappings in this app
    S4_CMIR: 'S4_CMIR',         // customer-material info record in S/4
    S4_MATERIAL: 'S4_MATERIAL', // the customer uses our SAP material number
};

const key = (s) => cleanText(s).toUpperCase();
const CHUNK = 20; // values per request, keeps the $filter URL short
const MAX_CUSTOMER_MATERIAL = 35;
const MAX_MATERIAL = 40;

const chunks = (list) => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK));

/**
 * Look up customer materials in S/4 for one customer.
 * @param {{soldToParty:string, salesOrganization:string, distributionChannel:string}} customer
 * @param {string[]} customerMaterials  as on the PO (case and spacing do not matter)
 * @returns {Promise<Map<string, {material:string|null, source:string|null, candidates:string[]}>>}
 *          see resolveS4Matches
 * @throws if S/4 cannot be read (not reachable, not authorized, ...)
 */
export async function lookupS4Materials(customer, customerMaterials) {
    const values = [...new Set(customerMaterials.map(key).filter(Boolean))];
    if (!values.length) return new Map();
    const [cmirRows, productRows] = await Promise.all([readCmirs(customer, values), readProducts(customer, values)]);
    return resolveS4Matches(values, cmirRows, productRows);
}

async function readCmirs({ soldToParty, salesOrganization, distributionChannel }, values) {
    const s4 = await cds.connect.to(CUSTOMER_MATERIAL_SERVICE);
    const { A_CustomerMaterial } = s4.entities;
    const rows = [];
    for (const chunk of chunks(values.filter((v) => v.length <= MAX_CUSTOMER_MATERIAL))) {
        rows.push(...await s4.run(SELECT.from(A_CustomerMaterial).columns('Material', 'MaterialByCustomer').where({
            Customer: soldToParty, SalesOrganization: salesOrganization, DistributionChannel: distributionChannel,
            MaterialByCustomer: { in: chunk },
        })));
    }
    return rows;
}

async function readProducts({ salesOrganization, distributionChannel }, values) {
    const s4 = await cds.connect.to(PRODUCT_SERVICE);
    const { A_ProductSalesDelivery } = s4.entities;
    const rows = [];
    for (const chunk of chunks(values.filter((v) => v.length <= MAX_MATERIAL))) {
        rows.push(...await s4.run(SELECT.from(A_ProductSalesDelivery).columns('Product', 'IsMarkedForDeletion').where({
            ProductSalesOrg: salesOrganization, ProductDistributionChnl: distributionChannel,
            Product: { in: chunk },
        })));
    }
    return rows;
}

/**
 * Pure resolution of the S/4 rows read for the given customer materials.
 * @param {string[]} values  customer materials (normalized: trimmed, upper case)
 * @param {{Material:string, MaterialByCustomer:string}[]} cmirRows  CMIRs of the customer's sales area
 * @param {{Product:string, IsMarkedForDeletion?:boolean}[]} productRows  products sold in that sales area
 * @returns {Map<string, {material:string|null, source:string|null, candidates:string[]}>}
 *          one entry per customer material S/4 knows: `material` + `source` when exactly one
 *          SAP material matches, otherwise `material` null and the `candidates` found.
 *          Customer materials S/4 does not know have no entry.
 */
export function resolveS4Matches(values, cmirRows, productRows) {
    const cmirs = new Map();
    for (const row of cmirRows) {
        const customerMaterial = key(row.MaterialByCustomer);
        const material = cleanText(row.Material);
        if (!customerMaterial || !material) continue;
        if (!cmirs.has(customerMaterial)) cmirs.set(customerMaterial, new Set());
        cmirs.get(customerMaterial).add(material);
    }
    const products = new Map(productRows.filter((r) => r.IsMarkedForDeletion !== true && cleanText(r.Product))
        .map((r) => [key(r.Product), cleanText(r.Product)]));

    const result = new Map();
    for (const value of values) {
        const fromCmir = [...(cmirs.get(value) ?? [])].sort();
        const sameNumber = products.get(value) ?? null;
        const candidates = sameNumber && !fromCmir.some((m) => key(m) === value) ? [...fromCmir, sameNumber] : fromCmir;
        if (!candidates.length) continue;
        if (candidates.length > 1) result.set(value, { material: null, source: null, candidates });
        else if (fromCmir.length) result.set(value, { material: fromCmir[0], source: MATERIAL_SOURCE.S4_CMIR, candidates });
        else result.set(value, { material: sameNumber, source: MATERIAL_SOURCE.S4_MATERIAL, candidates });
    }
    return result;
}
