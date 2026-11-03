import { Router } from "express";
import { prisma } from "../../lib/prisma";
import { requireBusiness } from "../../middleware/auth";
import { customerSchema, toCustomerData } from "../../controllers/customers.controller";

export const customersApiRouter = Router();

customersApiRouter.use("/api", requireBusiness);

/** Quick-create used by the "New Customer" popup on the Sale Invoice form. */
customersApiRouter.post("/api/customers", async (req, res) => {
  const business = res.locals.business;
  const parsed = customerSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(422).json({ errors: parsed.error.errors.map((e) => e.message) });
  }

  const customer = await prisma.customer.create({
    data: { businessId: business.id, ...toCustomerData(parsed.data) },
  });

  res.status(201).json({
    customer: { id: customer.id, name: customer.name, phone: customer.phone, state: customer.state, section: customer.section, partyType: customer.partyType },
  });
});

/** Section / department suggestions for one customer: those used on earlier documents, most used first. */
customersApiRouter.get("/api/customers/:id/departments", async (req, res) => {
  const business = res.locals.business;
  const customer = await prisma.customer.findFirst({ where: { id: req.params.id, businessId: business.id } });
  if (!customer) return res.status(404).json({ error: "Customer not found" });

  const used = await prisma.saleInvoice.groupBy({
    by: ["department"],
    where: { businessId: business.id, customerId: customer.id, department: { not: null }, docType: { in: ["SALE_INVOICE", "ESTIMATE", "CREDIT_NOTE"] } },
    _count: { _all: true },
    _max: { invoiceDate: true },
  });
  const seen = new Set<string>();
  const departments: string[] = [];
  const add = (value: string | null | undefined) => {
    const v = value?.trim();
    if (v && !seen.has(v.toLowerCase())) {
      seen.add(v.toLowerCase());
      departments.push(v);
    }
  };
  used
    .sort((a, b) => b._count._all - a._count._all || (b._max.invoiceDate?.getTime() ?? 0) - (a._max.invoiceDate?.getTime() ?? 0))
    .forEach((u) => add(u.department));
  // Values saved on the customer record itself (older setup)
  add(customer.section);
  add(customer.department);

  res.json({ departments });
});
