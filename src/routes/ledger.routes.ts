import { Router } from "express";
import { requireBusiness } from "../middleware/auth";
import * as ledger from "../controllers/ledger.controller";

/** Customer ledger (rough sales register). Independent of every other module; see ledgerService. */
export const ledgerRouter = Router();

ledgerRouter.get("/ledger", requireBusiness, ledger.ledgerHome);
ledgerRouter.get("/ledger/customer/:customerId", requireBusiness, ledger.customerPage);
ledgerRouter.get("/ledger/customer/:customerId/new", requireBusiness, ledger.showNewEntry);
ledgerRouter.post("/ledger/customer/:customerId/new", requireBusiness, ledger.saveEntry);
ledgerRouter.get("/ledger/customer/:customerId/invoice", requireBusiness, ledger.showGenerate);
ledgerRouter.post("/ledger/customer/:customerId/invoice", requireBusiness, ledger.generate);
ledgerRouter.post("/api/ledger/customer/:customerId/preview", requireBusiness, ledger.preview);
ledgerRouter.get("/ledger/entries/:id/edit", requireBusiness, ledger.showEditEntry);
ledgerRouter.post("/ledger/entries/:id/edit", requireBusiness, ledger.saveEntry);
ledgerRouter.post("/ledger/entries/:id/delete", requireBusiness, ledger.removeEntry);
