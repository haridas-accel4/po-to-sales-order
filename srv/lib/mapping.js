import cds from '@sap/cds';
import { issue } from './validation.js';
import { cleanText } from './text.js';
import { MATERIAL_SOURCE } from './s4-material-lookup.js';

/**
 * Master-data mapping. Lookups use the maintained mapping tables and, for materials,
 * a unique match in S/4 (srv/lib/s4-material-lookup.js); nothing is guessed.
 * Unknown values produce ERROR issues (-> NEEDS_REVIEW).
 */

const key = (s) => cleanText(s).toUpperCase();
const isActive = (row) => row.active !== false;

/**
 * Customer mapping: Customers.customerId -> sold-to party.
 * @returns {Promise<{customer:object|null, issues:object[]}>}
 */
export async function mapCustomer(customerId) {
    if (!customerId) {
        return { customer: null, issues: [issue('ERROR', 'CUSTOMER_MISSING',
            'No customer identified for this PO (see the processing log). Set the customer and revalidate, ' +
            'or add an identifier from this PO to the customer for future POs.', { field: 'customerId' })] };
    }
    const { Customers } = cds.entities('po2so');
    const customer = await SELECT.one.from(Customers).where({ customerId });
    if (!customer || !isActive(customer) || !customer.soldToParty) {
        return { customer: null, issues: [issue('ERROR', 'CUSTOMER_UNKNOWN',
            `Customer '${customerId}' is not maintained (or inactive / without sold-to party) in the customer mapping.`, { field: 'customerId' })] };
    }
    return { customer, issues: [] };
}

/** Load material mappings of one sold-to party: Map<CUSTOMERMATERIAL, material>. */
export async function loadMaterialMap(soldToParty) {
    if (!soldToParty) return new Map();
    const { MaterialMappings } = cds.entities('po2so');
    const rows = await SELECT.from(MaterialMappings).where({ soldToParty });
    return new Map(rows.filter((r) => isActive(r) && r.material).map((r) => [key(r.customerMaterial), r.material]));
}

/** Load UoM mappings: Map<EXTERNALUOM, sapUnit>. */
export async function loadUomMap() {
    const { UomMappings } = cds.entities('po2so');
    const rows = await SELECT.from(UomMappings);
    return new Map(rows.filter((r) => r.sapUnit).map((r) => [key(r.externalUom), r.sapUnit]));
}

/** Customer materials of the items that the app's mapping does not cover (to look up in S/4). */
export function unmappedCustomerMaterials(items, materialMap) {
    return items.map((it) => it.customerMaterial).filter((m) => cleanText(m) && !materialMap.has(key(m)));
}

/**
 * Pure mapping of items (customer material -> SAP material, external UoM -> SAP UoM).
 *
 * SAP material, first match wins:
 *   1. the app's material mapping (always wins, also over S/4)
 *   2. the unique match in S/4 (`s4Matches`, from lookupS4Materials)
 * Otherwise MATERIAL_UNMAPPED (no or no clear match in S/4) or MATERIAL_LOOKUP_FAILED
 * (`s4Error`: S/4 could not be read) - both ask for a mapping in the app.
 *
 * @param {{customerKnown?:boolean, s4Matches?:Map, s4Error?:string|null}} options
 * @returns {{items:object[], issues:object[]}} items with `material` / `materialSource` / `sapUom` set (or null)
 */
export function mapItems(items, materialMap, uomMap, { customerKnown = true, s4Matches = new Map(), s4Error = null } = {}) {
    const issues = [];
    const mapped = items.map((it) => {
        const lineNumber = it.lineNumber ?? null;
        const customerMaterial = it.customerMaterial ? key(it.customerMaterial) : '';
        let material = customerMaterial ? materialMap.get(customerMaterial) ?? null : null;
        let materialSource = material ? MATERIAL_SOURCE.APP_MAPPING : null;
        const s4 = customerMaterial && !material ? s4Matches.get(customerMaterial) : null;
        if (s4?.material) {
            material = s4.material;
            materialSource = s4.source;
        }
        const sapUom = it.customerUom ? uomMap.get(key(it.customerUom)) ?? null : null;
        // without a known customer, material mapping cannot be resolved; the customer issue covers it
        if (customerMaterial && !material && customerKnown) {
            issues.push(unmappedMaterialIssue(it.customerMaterial, s4, s4Error, lineNumber));
        }
        if (it.customerUom && !sapUom) {
            issues.push(issue('ERROR', 'UOM_UNMAPPED', `Unit of measure '${it.customerUom}' has no SAP UoM mapping.`, { field: 'customerUom', lineNumber }));
        }
        return { ...it, material, materialSource, sapUom };
    });
    return { items: mapped, issues };
}

function unmappedMaterialIssue(customerMaterial, s4, s4Error, lineNumber) {
    const where = { field: 'customerMaterial', lineNumber };
    if (s4Error) {
        return issue('ERROR', 'MATERIAL_LOOKUP_FAILED',
            `Customer material '${customerMaterial}' has no mapping in the app, and S/4 could not be checked for a matching material ` +
            `(${s4Error}). Revalidate the order when S/4 is reachable, or add a mapping.`, where);
    }
    if (s4?.candidates?.length > 1) {
        return issue('ERROR', 'MATERIAL_UNMAPPED',
            `Customer material '${customerMaterial}' matches more than one SAP material in S/4 (${s4.candidates.join(', ')}). ` +
            'Add a mapping to choose the right one.', where);
    }
    return issue('ERROR', 'MATERIAL_UNMAPPED',
        `Customer material '${customerMaterial}' has no mapping in the app and no match in S/4 (no customer-material info record, ` +
        "and no SAP material with this number in the customer's sales area). Add a mapping.", where);
}
