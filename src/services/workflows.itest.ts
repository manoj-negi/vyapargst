import crypto from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { toDecimal } from "../lib/decimal";
import { cancelDocument, saveDocument, type ActionContext, type DocumentInput, type DocumentLineInput } from "./documents/documentService";
import { cancelVoucher, createVoucher } from "./payments/paymentService";
import { partyBalances, partyStatement } from "./parties/ledger";
import { createExpense } from "./expenses/expenseService";
import { cashBankReport, gstSummaryReport, salesReport } from "./reports/reports";
import { buildInvoiceViewModel } from "./invoice/invoiceView";

// Every test gets its own business, so tests never see each other's data.
async function setup(policy: "PREVENT" | "ALLOW_WITH_WARNING" = "ALLOW_WITH_WARNING") {
  const user = await prisma.user.create({ data: { email: `t-${crypto.randomUUID()}@test.local`, passwordHash: "x", name: "Tester" } });
  const business = await prisma.business.create({
    data: { ownerId: user.id, name: "Test Traders", state: "Uttarakhand", gstin: "05ABCDE1234F1Z5", settings: { create: { negativeStockPolicy: policy } } },
    include: { settings: true },
  });
  const [gst12, gst18] = await Promise.all(
    [12, 18].map((rate) =>
      prisma.taxMaster.create({ data: { businessId: business.id, name: `GST ${rate}%`, rate, cgstRate: rate / 2, sgstRate: rate / 2, igstRate: rate } })
    )
  );
  const pen = await prisma.product.create({
    data: { businessId: business.id, name: "Pen", hsnCode: "9608", salePrice: 100, purchasePrice: 60, taxId: gst18.id, openingStock: 50, currentStock: 50 },
  });
  const book = await prisma.product.create({
    data: { businessId: business.id, name: "Notebook", hsnCode: "4820", salePrice: 112, priceType: "INCLUSIVE", purchasePrice: 70, taxId: gst12.id, openingStock: 20, currentStock: 20 },
  });
  const customer = await prisma.customer.create({ data: { businessId: business.id, name: "Local Customer", state: "Uttarakhand" } });
  const outstation = await prisma.customer.create({ data: { businessId: business.id, name: "Delhi Customer", state: "Delhi", openingBalance: 500 } });
  const supplier = await prisma.customer.create({ data: { businessId: business.id, name: "Supplier Co", state: "Uttarakhand", partyType: "SUPPLIER", openingBalance: -1000 } });
  const ctx: ActionContext = { business, userId: user.id };
  return { ctx, business, pen, book, customer, outstation, supplier, gst18 };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

const line = (product: { id: string; name: string }, quantity: number, unitPrice: number, over: Partial<DocumentLineInput> = {}): DocumentLineInput => ({
  productId: product.id,
  productName: product.name,
  quantity,
  unitPrice,
  priceType: "EXCLUSIVE",
  discountValue: 0,
  discountType: "PERCENTAGE",
  gstRate: 0, // ignored for catalog items: the rate comes from the product master
  ...over,
});

const stockOf = async (id: string) => toDecimal((await prisma.product.findUniqueOrThrow({ where: { id } })).currentStock).toNumber();
const docOf = (id: string) => prisma.saleInvoice.findUniqueOrThrow({ where: { id } });
const money = (v: unknown) => toDecimal(v as string).toFixed(2);

afterAll(async () => {
  await prisma.$disconnect();
});

describe("sale invoices", () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await setup();
  });

  it("saves totals, stock, payment and party balance together", async () => {
    const input: DocumentInput = {
      partyId: f.customer.id,
      items: [line(f.pen, 3, 100), line(f.book, 2, 112, { priceType: "INCLUSIVE" })],
      paidNowAmount: 200,
      paidNowMode: "UPI",
    };
    const { document } = await saveDocument(f.ctx, "SALE_INVOICE", input);

    // Pen: 300 + 18% = 354 (CGST/SGST 27 each). Notebook: 224 inclusive of 12% -> taxable 200, tax 24.
    expect(document.invoiceNo).toBe("INV-0001");
    expect(money(document.taxableAmount)).toBe("500.00");
    expect(money(document.cgst)).toBe("39.00");
    expect(money(document.sgst)).toBe("39.00");
    expect(money(document.total)).toBe("578.00");
    expect(money(document.receivedAmount)).toBe("200.00");
    expect(money(document.balance)).toBe("378.00");
    expect(document.paymentStatus).toBe("PARTIALLY_PAID");

    expect(await stockOf(f.pen.id)).toBe(47);
    expect(await stockOf(f.book.id)).toBe(18);

    const vouchers = await prisma.paymentVoucher.findMany({ where: { businessId: f.business.id } });
    expect(vouchers).toHaveLength(1);
    expect(vouchers[0].mode).toBe("UPI");

    const balance = (await partyBalances(f.business.id)).get(f.customer.id)!;
    expect(balance.toFixed(2)).toBe("378.00");
  });

  it("uses IGST for an inter-state customer", async () => {
    const { document } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.outstation.id, items: [line(f.pen, 1, 100)] });
    expect(document.taxType).toBe("INTER_STATE");
    expect(money(document.igst)).toBe("18.00");
    expect(money(document.cgst)).toBe("0.00");
  });

  it("does not create a second invoice when the same form is submitted twice", async () => {
    const input: DocumentInput = { partyId: f.customer.id, items: [line(f.pen, 2, 100)], paidNowAmount: 236, clientToken: crypto.randomUUID() };
    const [a, b] = await Promise.all([saveDocument(f.ctx, "SALE_INVOICE", input), saveDocument(f.ctx, "SALE_INVOICE", input)]);
    expect(a.document.id).toBe(b.document.id);
    expect([a.duplicate, b.duplicate].filter(Boolean)).toHaveLength(1);
    expect(await prisma.saleInvoice.count({ where: { businessId: f.business.id } })).toBe(1);
    expect(await prisma.paymentVoucher.count({ where: { businessId: f.business.id } })).toBe(1);
    expect(await stockOf(f.pen.id)).toBe(48);
  });

  it("gives concurrent invoices consecutive unique numbers and exact stock", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () => saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, items: [line(f.pen, 1, 100)] }))
    );
    const numbers = results.map((r) => r.document.invoiceNo).sort();
    expect(numbers).toEqual(["INV-0001", "INV-0002", "INV-0003", "INV-0004", "INV-0005", "INV-0006"]);
    expect(await stockOf(f.pen.id)).toBe(44);
  });

  it("editing reverses the old stock and applies the new quantities", async () => {
    const { document } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, items: [line(f.pen, 5, 100), line(f.book, 1, 112)] });
    expect(await stockOf(f.pen.id)).toBe(45);

    await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, items: [line(f.pen, 2, 100)] }, document.id);
    expect(await stockOf(f.pen.id)).toBe(48);
    expect(await stockOf(f.book.id)).toBe(20);

    const net = await prisma.stockTransaction.groupBy({ by: ["productId"], where: { referenceInvoiceId: document.id }, _sum: { quantity: true } });
    const byProduct = Object.fromEntries(net.map((n) => [n.productId, toDecimal(n._sum.quantity).toNumber()]));
    expect(byProduct[f.pen.id]).toBe(-2);
    expect(byProduct[f.book.id]).toBe(0);
    expect((await docOf(document.id)).invoiceNo).toBe("INV-0001");
  });

  it("refuses an edit that makes the total smaller than what was already paid, and changes nothing", async () => {
    const { document } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, items: [line(f.pen, 5, 100)], paidNowAmount: 590 });
    await expect(saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, items: [line(f.pen, 1, 100)] }, document.id)).rejects.toThrow(/exceed its total/);
    const after = await docOf(document.id);
    expect(money(after.total)).toBe("590.00");
    expect(await stockOf(f.pen.id)).toBe(45);
    expect(await prisma.saleInvoiceItem.count({ where: { invoiceId: document.id } })).toBe(1);
  });

  it("keeps the original tax rate and price type on lines that were already on the invoice", async () => {
    const { document } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, items: [line(f.pen, 1, 100)] });
    const gst12 = await prisma.taxMaster.findFirstOrThrow({ where: { businessId: f.business.id, rate: 12 } });
    await prisma.product.update({ where: { id: f.pen.id }, data: { taxId: gst12.id, salePrice: 999, priceType: "INCLUSIVE" } });

    const view = await buildInvoiceViewModel(document.id, f.business.id);
    expect(money(view.invoice.total)).toBe("118.00");
    expect(Number(view.items[0].taxRate)).toBe(18);

    const { document: edited } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, items: [line(f.pen, 2, 100)] }, document.id);
    expect(money(edited.total)).toBe("236.00"); // still 18%, still exclusive
  });

  it("keeps the business and party details the invoice was issued with", async () => {
    const { document } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, items: [line(f.pen, 1, 100)] });
    await prisma.business.update({ where: { id: f.business.id }, data: { name: "Renamed Traders", gstin: "05ZZZZZ9999Z1Z5" } });
    const view = await buildInvoiceViewModel(document.id, f.business.id);
    expect(view.business.name).toBe("Test Traders");
    expect(view.business.gstin).toBe("05ABCDE1234F1Z5");
  });

  it("rolls back everything when stock would go negative under the PREVENT policy", async () => {
    const g = await setup("PREVENT");
    await expect(saveDocument(g.ctx, "SALE_INVOICE", { partyId: g.customer.id, items: [line(g.pen, 51, 100)], paidNowAmount: 10 })).rejects.toThrow(/Insufficient stock/);
    expect(await prisma.saleInvoice.count({ where: { businessId: g.business.id } })).toBe(0);
    expect(await prisma.paymentVoucher.count({ where: { businessId: g.business.id } })).toBe(0);
    expect(await stockOf(g.pen.id)).toBe(50);
    // The number was not consumed either
    const { document } = await saveDocument(g.ctx, "SALE_INVOICE", { partyId: g.customer.id, items: [line(g.pen, 1, 100)] });
    expect(document.invoiceNo).toBe("INV-0001");
  });

  it("cancels only after payments are cancelled, reverses stock once, and refuses a second cancel", async () => {
    const { document } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, items: [line(f.pen, 4, 100)], paidNowAmount: 100 });
    await expect(cancelDocument(f.ctx, "SALE_INVOICE", document.id, "mistake")).rejects.toThrow(/payments recorded/);

    const voucher = await prisma.paymentVoucher.findFirstOrThrow({ where: { businessId: f.business.id } });
    await cancelVoucher(f.ctx, voucher.id, "wrong entry");
    expect(money((await docOf(document.id)).balance)).toBe("472.00");

    await cancelDocument(f.ctx, "SALE_INVOICE", document.id, "mistake");
    expect(await stockOf(f.pen.id)).toBe(50);
    await expect(cancelDocument(f.ctx, "SALE_INVOICE", document.id, "again")).rejects.toThrow(/already cancelled/);
    expect(await stockOf(f.pen.id)).toBe(50);
    expect((await partyBalances(f.business.id)).get(f.customer.id)!.toFixed(2)).toBe("0.00");

    const audit = await prisma.auditLog.findMany({ where: { entityId: document.id }, orderBy: { createdAt: "asc" } });
    expect(audit.map((a) => a.action)).toEqual(["CREATE", "CANCEL"]);
  });
});

describe("estimates and returns", () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await setup();
  });

  it("estimate has no stock or balance effect and converts to exactly one invoice", async () => {
    const { document: est } = await saveDocument(f.ctx, "ESTIMATE", { partyId: f.customer.id, items: [line(f.pen, 10, 100)] });
    expect(est.invoiceNo).toBe("EST-0001");
    expect(await stockOf(f.pen.id)).toBe(50);
    expect((await partyBalances(f.business.id)).get(f.customer.id)!.toNumber()).toBe(0);

    const { document: inv } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, items: [line(f.pen, 10, 100)], convertedFromId: est.id });
    expect(inv.convertedFromId).toBe(est.id);
    expect(await stockOf(f.pen.id)).toBe(40);

    await expect(
      saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, items: [line(f.pen, 10, 100)], convertedFromId: est.id })
    ).rejects.toThrow(/already been converted/);
    expect(await stockOf(f.pen.id)).toBe(40);
    expect(await prisma.saleInvoice.count({ where: { businessId: f.business.id, docType: "SALE_INVOICE" } })).toBe(1);
  });

  it("credit note returns stock, sets off the invoice balance and limits quantities", async () => {
    const { document: inv } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, items: [line(f.pen, 5, 100)] });
    const { document: cn } = await saveDocument(f.ctx, "CREDIT_NOTE", {
      partyId: f.customer.id,
      originalDocId: inv.id,
      adjustAgainstOriginal: true,
      items: [line(f.pen, 2, 100)],
    });
    expect(cn.invoiceNo).toBe("CN-0001");
    expect(money(cn.total)).toBe("236.00");
    expect(money(cn.adjustedAmount)).toBe("236.00");
    expect(await stockOf(f.pen.id)).toBe(47);

    const after = await docOf(inv.id);
    expect(money(after.balance)).toBe("354.00");
    expect(after.paymentStatus).toBe("PARTIALLY_PAID");
    expect((await partyBalances(f.business.id)).get(f.customer.id)!.toFixed(2)).toBe("354.00");

    await expect(
      saveDocument(f.ctx, "CREDIT_NOTE", { partyId: f.customer.id, originalDocId: inv.id, items: [line(f.pen, 4, 100)] })
    ).rejects.toThrow(/Only 3/);

    // Invoice cannot be cancelled while the credit note is active; cancelling the note restores everything
    await expect(cancelDocument(f.ctx, "SALE_INVOICE", inv.id, "x")).rejects.toThrow(/credit\/debit notes/);
    await cancelDocument(f.ctx, "CREDIT_NOTE", cn.id, "entered wrongly");
    expect(money((await docOf(inv.id)).balance)).toBe("590.00");
    expect(await stockOf(f.pen.id)).toBe(45);
  });

  it("purchase bill adds stock and a payable; payment out settles it oldest first; debit note reverses", async () => {
    const { document: bill } = await saveDocument(f.ctx, "PURCHASE_BILL", {
      partyId: f.supplier.id,
      partyInvoiceNo: "SUP/77",
      items: [line(f.pen, 10, 60)],
    });
    expect(bill.invoiceNo).toBe("PB-0001");
    expect(money(bill.total)).toBe("708.00");
    expect(await stockOf(f.pen.id)).toBe(60);
    // Opening payable 1000 + bill 708
    expect((await partyBalances(f.business.id)).get(f.supplier.id)!.toFixed(2)).toBe("-1708.00");

    const { voucher } = await createVoucher(f.ctx, { direction: "OUT", partyId: f.supplier.id, date: new Date(), amount: 500, mode: "BANK_TRANSFER", autoAllocate: true });
    expect(voucher.voucherNo).toBe("PO-0001");
    expect(money((await docOf(bill.id)).balance)).toBe("208.00");
    expect((await partyBalances(f.business.id)).get(f.supplier.id)!.toFixed(2)).toBe("-1208.00");

    const { document: dn } = await saveDocument(f.ctx, "DEBIT_NOTE", { partyId: f.supplier.id, originalDocId: bill.id, adjustAgainstOriginal: true, items: [line(f.pen, 1, 60)] });
    // 60 + 18% = 70.80, rounded to 71 by the business's automatic round-off
    expect(money(dn.total)).toBe("71.00");
    expect(money(dn.adjustedAmount)).toBe("71.00");
    expect(await stockOf(f.pen.id)).toBe(59);
    expect(money((await docOf(bill.id)).balance)).toBe("137.00");
    expect((await partyBalances(f.business.id)).get(f.supplier.id)!.toFixed(2)).toBe("-1137.00");
  });

  it("rejects allocating more than a bill's balance and leaves nothing behind", async () => {
    const { document: inv } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, items: [line(f.pen, 1, 100)] });
    await expect(
      createVoucher(f.ctx, { direction: "IN", partyId: f.customer.id, date: new Date(), amount: 200, mode: "CASH", allocations: [{ documentId: inv.id, amount: 200 }] })
    ).rejects.toThrow(/exceed its total/);
    expect(await prisma.paymentVoucher.count({ where: { businessId: f.business.id } })).toBe(0);
    expect(money((await docOf(inv.id)).balance)).toBe("118.00");
  });
});

describe("ledger and reports", () => {
  it("statement, balances, cash book and GST summary agree with each other", async () => {
    const f = await setup();
    const day = (d: number) => new Date(Date.UTC(2026, 9, d, 6));
    const { document: inv1 } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.outstation.id, date: day(1), items: [line(f.pen, 2, 100)] });
    await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.outstation.id, date: day(5), items: [line(f.book, 1, 112, { priceType: "INCLUSIVE" })], chargesAmount: 50, chargesTaxRate: 18 });
    await createVoucher(f.ctx, { direction: "IN", partyId: f.outstation.id, date: day(7), amount: 300, mode: "CASH", autoAllocate: true });
    await createExpense(f.ctx, { date: day(8), categoryName: "Rent", amount: 1500, mode: "BANK_TRANSFER" });

    // inv1 = 236; inv2 = 112 + 50 + 9 charges tax = 171; opening 500; paid 300
    const balance = (await partyBalances(f.business.id)).get(f.outstation.id)!;
    expect(balance.toFixed(2)).toBe("607.00");
    expect(money((await docOf(inv1.id)).balance)).toBe("0.00");

    const statement = await partyStatement(f.business.id, f.outstation.id, day(3), day(31));
    expect(statement.openingBalance.toFixed(2)).toBe("736.00"); // 500 + inv1
    expect(statement.closingBalance.toFixed(2)).toBe("607.00");
    expect(statement.entries.map((e) => e.kind)).toEqual(["Sale Invoice", "Payment In"]);

    // Cash book: the payment and the expense, but not the unpaid invoice amounts
    const cash = await cashBankReport(f.business.id, { from: day(1), to: day(31) });
    expect(cash.rows).toHaveLength(2);

    const sales = await salesReport(f.business.id, { from: day(1), to: day(31) });
    const gst = await gstSummaryReport(f.business.id, { from: day(1), to: day(31) });
    const salesTotal = sales.footer![0];
    const outward = gst.rows.find((r) => r[0] === "Total outward")!;
    expect(sales.columns[4]).toBe("Section / Department");
    expect(sales.columns[6]).toBe("Taxable ₹");
    expect(outward[3]).toBe(salesTotal[6]); // taxable: 200 + 100 + 50 charges
    expect(outward[3]).toBe("350.00");
    expect(outward[6]).toBe(salesTotal[9]); // IGST
  });
});

describe("invoices saved by the previous version of the app", () => {
  it("can be viewed and edited with correct stock, keeping their number and historical rate", async () => {
    const f = await setup();
    // Shape of an old invoice: no docType-specific fields, no snapshots, line priceType null, and an
    // earlier edit that wrote a SALE row plus a "Restored from cancelled invoice" ADJUSTMENT row.
    const old = await prisma.saleInvoice.create({
      data: {
        businessId: f.business.id, customerId: f.customer.id, invoiceNo: "INV-0007", placeOfSupply: "Uttarakhand", taxType: "INTRA_STATE",
        subtotal: 300, taxableAmount: 300, cgst: 27, sgst: 27, total: 354, balance: 354,
        items: { create: [{ productId: f.pen.id, productName: "Pen", hsn: "9608", quantity: 3, rate: 100, taxRate: 18, taxableAmount: 300, cgst: 27, sgst: 27, finalAmount: 354 }] },
      },
    });
    await prisma.stockTransaction.createMany({
      data: [
        { productId: f.pen.id, type: "SALE", quantity: -5, resultingStock: 45, referenceInvoiceId: old.id },
        { productId: f.pen.id, type: "ADJUSTMENT", quantity: 5, resultingStock: 50, referenceInvoiceId: old.id, note: "Restored from cancelled invoice" },
        { productId: f.pen.id, type: "SALE", quantity: -3, resultingStock: 47, referenceInvoiceId: old.id },
      ],
    });
    await prisma.product.update({ where: { id: f.pen.id }, data: { currentStock: 47 } });

    const view = await buildInvoiceViewModel(old.id, f.business.id);
    expect(view.business.name).toBe("Test Traders"); // falls back to the live record
    expect(view.hsnTaxGroups[0].totalTax).toBe(54);

    const { document } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, items: [line(f.pen, 4, 100)] }, old.id);
    expect(document.invoiceNo).toBe("INV-0007");
    expect(money(document.total)).toBe("472.00");
    expect(await stockOf(f.pen.id)).toBe(46);
  });
});

describe("section / department on invoices", () => {
  it("is stored per invoice, never on the customer, and does not change totals", async () => {
    const f = await setup();
    const before = await prisma.customer.findUniqueOrThrow({ where: { id: f.customer.id } });
    const { document: a } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, department: "  Retail   Asset Hub ", items: [line(f.pen, 1, 100)] });
    const { document: b } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, department: "HRM", items: [line(f.pen, 1, 100)] });
    const { document: c } = await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, department: "", items: [line(f.pen, 1, 100)] });

    expect(a.department).toBe("Retail Asset Hub");
    expect(b.department).toBe("HRM");
    expect(c.department).toBeNull();
    expect([a, b, c].map((d) => money(d.total))).toEqual(["118.00", "118.00", "118.00"]);

    // Changing one invoice's department leaves the others and the customer alone
    await saveDocument(f.ctx, "SALE_INVOICE", { partyId: f.customer.id, department: "GA", items: [line(f.pen, 1, 100)] }, a.id);
    expect((await docOf(a.id)).department).toBe("GA");
    expect((await docOf(b.id)).department).toBe("HRM");
    const after = await prisma.customer.findUniqueOrThrow({ where: { id: f.customer.id } });
    expect([after.section, after.department, after.updatedAt.getTime()]).toEqual([before.section, before.department, before.updatedAt.getTime()]);
    expect(await prisma.customer.count({ where: { businessId: f.business.id } })).toBe(3);

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: a.id, action: "UPDATE" } });
    expect(audit.detail).toMatchObject({ previousDepartment: "Retail Asset Hub", newDepartment: "GA" });

    // Shown on the invoice view and in the sales register
    expect((await buildInvoiceViewModel(b.id, f.business.id)).invoice.department).toBe("HRM");
    const register = await salesReport(f.business.id, {});
    const deptCol = register.columns.indexOf("Section / Department");
    expect(register.rows.map((r) => r[deptCol]).sort()).toEqual(["", "GA", "HRM"]);
  });

  it("is ignored on purchase bills", async () => {
    const f = await setup();
    const { document } = await saveDocument(f.ctx, "PURCHASE_BILL", { partyId: f.supplier.id, department: "Stores", items: [line(f.pen, 1, 60)] });
    expect(document.department).toBeNull();
  });
});
