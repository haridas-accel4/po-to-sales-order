/*
 * SAP Cloud ERP Product Master API (OData V2), communication scenario SAP_COM_0009.
 *
 * Hand-written subset of API_PRODUCT_SRV with the field names of the released API.
 * The app only reads the sales data of a product, to find out whether a customer's
 * material number is itself an SAP material sold in the customer's sales area
 * (srv/lib/s4-material-lookup.js). Locally CAP mocks it with test/data.
 *
 * To switch to the full model, download the EDMX from SAP Business Accelerator Hub
 * and run:  cds import API_PRODUCT_SRV.edmx --as cds --force
 */
@cds.external: true
service API_PRODUCT_SRV {

    @cds.external: true
    @cds.persistence.skip: true
    entity A_ProductSalesDelivery {
        key Product                 : String(40);
        key ProductSalesOrg         : String(4);
        key ProductDistributionChnl : String(2);
            IsMarkedForDeletion     : Boolean;
    }
}
