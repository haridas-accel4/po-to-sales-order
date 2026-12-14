/*
 * SAP Cloud ERP Customer Material API (OData V2): the customer-material info records
 * (CMIR) maintained in SAP - "customer X calls our material Y Z".
 *
 * Hand-written subset of API_CUSTOMER_MATERIAL_SRV with the field names of the released
 * API, read by srv/lib/s4-material-lookup.js. Locally CAP mocks it with test/data.
 *
 * To switch to the full model, download the EDMX from SAP Business Accelerator Hub
 * and run:  cds import API_CUSTOMER_MATERIAL_SRV.edmx --as cds --force
 */
@cds.external: true
service API_CUSTOMER_MATERIAL_SRV {

    @cds.external: true
    @cds.persistence.skip: true
    entity A_CustomerMaterial {
        key SalesOrganization             : String(4);
        key DistributionChannel           : String(2);
        key Customer                      : String(10);
        key Material                      : String(40);
            MaterialByCustomer            : String(35);
            MaterialDescriptionByCustomer : String(40);
    }
}
