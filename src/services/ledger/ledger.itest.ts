import crypto from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../../lib/prisma";
import { toDecimal } from "../../lib/decimal";
import { cancelDocument, saveDocument, type ActionContext } from "../documents/documentService";
import { partyBalances } from "../parties/ledger";
import { salesReport } from "../reports/reports";
import { createEntry, customerLedger, deleteEntry, generateInvoice, ledgerCustomers, previewInvoice, updateEntry } from "./ledgerService";

async function setup() {
  const user = await prisma.user.create({ data: { email: `t-${crypto.randomUUID()}@test.local`, passwordHash: "x", name: "Tester" } });
  const business = await prisma.business.create({
    data: { ownerId: user.id, name: "Test Stationers", state: "Uttarakhand", settings: { create: {} } },
    include: { settings: true },
  });
  const [gst12, gst18] = await Promise.all(
    [12, 18].map((rate) =>
      prisma.taxMaster.create({ data: { businessId: business.id, name: `GST ${rate}%`, rate, cgstRate: rate / 2, sgstRate: rate / 2, igstRate: rate } })
    )
  );
  const unit = await prisma.unit.create({ data: { businessId: business.id, name: "PCS", shortName: "pcs" } });
  const mk = (name: string, salePrice: number, taxId: string, priceType: "INCLUSIVE" | "EXCLUSIVE" = "EXCLUSIVE") =>
    prisma.product.create({ data: { businessId: business.id, name, salePrice, priceType, taxId, unitId: unit.id, openingStock: 100, currentStock: 100, purchasePrice: 1 } });
  const pen = await mk("Pen", 10, gst18.id);
  const register = await mk("Register", 50, gst12.id);
  const paper = await mk("A4 Paper Ream", 250, gst12.id, "INCLUSIVE");
  const folder = await mk("File Folder", 20, gst18.id);
  const sbi = await prisma.customer.create({ data: { businessId: business.id, name: "SBI Bank", state: "Uttarakhand", department: "Main Branch" } });
  const delhi = await prisma.customer.create({ data: { businessId: business.id, name: "Delhi Office", state: "Delhi" } });
  const ctx: ActionContext = { business, userId: user.id };
  return { ctx, business, pen, register, paper, folder, sbi, delhi };
}
type F = Awaited<ReturnType<typeof setup>>;

const stock = async (id: string) => toDecimal((await prisma.product.findUniqueOrThrow({ where: { id } })).currentStock).toNumber();
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const money = (v: unknown) => toDecimal(v as string).toFixed(2);

/** The SBI example: four purchases on four dates */
async function fourEntries(f: F) {
  return [
    await createEntry(f.ctx, f.sbi.id, { date: d("2026-12-10"), items: [{ productId: f.pen.id, quantity: 20, price: 10 }] }),
    await createEntry(f.ctx, f.sbi.id, { date: d("2026-12-11"), items: [{ productId: f.register.id, quantity: 10, price: 50 }] }),
    await createEntry(f.ctx, f.sbi.id, { date: d("2026-12-12"), items: [{ productId: f.paper.id, quantity: 5, price: 250 }] }),
    await createEntry(f.ctx, f.sbi.id, { date: d("2026-12-14"), items: [{ productId: f.folder.id, quantity: 20, price: 20 }] }),
  ];
}

afterAll(async () => {
  await prisma.$disconnect();
});

describe("customer ledger (rough register)", () => {
  let f: F;
  beforeEach(async () => {
    f = await setup();
  });

  it("records entries without touching stock, invoices, balances, payments or reports", async () => {
    const entries = await fourEntries(f);
    expect(entries.map((e) => money(e.items[0].amount))).toEqual(["200.00", "500.00", "1250.00", "400.00"]);

    for (const p of [f.pen, f.register, f.paper, f.folder]) expect(await stock(p.id)).toBe(100);
    expect(await prisma.stockTransaction.count({ where: { product: { businessId: f.business.id } } })).toBe(0);
    expect(await prisma.saleInvoice.count({ where: { businessId: f.business.id } })).toBe(0);
    expect(await prisma.paymentVoucher.count({ where: { businessId: f.business.id } })).toBe(0);
    expect(await prisma.invoiceSequence.count({ where: { businessId: f.business.id } })).toBe(0);
    expect((await partyBalances(f.business.id)).get(f.sbi.id)!.toFixed(2)).toBe("0.00");
    expect((await salesReport(f.business.id, {})).rows).toHaveLength(0);

    const ledger = await customerLedger(f.business.id, f.sbi.id);
    expect(ledger.pendingCount).toBe(4);
    expect(ledger.pendingAmount.toFixed(2)).toBe("2350.00");
    const list = await ledgerCustomers(f.business.id);
    expect(list.find((c) => c.id === f.sbi.id)!.pendingEntries).toBe(4);
  });

  it("edits and deletes pending entries with an audit trail; product name and unit come from the item master", async () => {
    const [e1, e2] = await fourEntries(f);
    const edited = await updateEntry(f.ctx, e1.id, { date: d("2026-12-09"), items: [{ productId: f.pen.id, quantity: 25, price: 9 }, { productId: f.folder.id, quantity: 1, price: 20 }] });
    expect(edited.items).toHaveLength(2);
    expect(money(edited.items.find((i) => i.productId === f.pen.id)!.amount)).toBe("225.00");
    expect(edited.items[0].productName).toBe("Pen");
    expect(edited.items[0].unit).toBe("PCS");
    await deleteEntry(f.ctx, e2.id);
    expect(await prisma.ledgerEntry.count({ where: { businessId: f.business.id } })).toBe(3);
    expect(await prisma.ledgerItem.count({ where: { entryId: e2.id } })).toBe(0);
    const audit = await prisma.auditLog.findMany({ where: { businessId: f.business.id, entity: "LEDGER_ENTRY" } });
    expect(audit.map((a) => a.action).sort()).toEqual(["CREATE", "CREATE", "CREATE", "CREATE", "DELETE", "UPDATE"]);
  });

  it("rejects bad input and products from another business", async () => {
    await expect(createEntry(f.ctx, f.sbi.id, { date: d("2026-12-10"), items: [] })).rejects.toThrow(/at least one item/);
    await expect(createEntry(f.ctx, f.sbi.id, { date: d("2026-12-10"), items: [{ productId: f.pen.id, quantity: 0, price: 10 }] })).rejects.toThrow(/more than 0/);
    await expect(createEntry(f.ctx, f.sbi.id, { date: d("2026-12-10"), items: [{ productId: f.pen.id, quantity: 1, price: -1 }] })).rejects.toThrow(/negative/);
    const other = await setup();
    await expect(createEntry(f.ctx, f.sbi.id, { date: d("2026-12-10"), items: [{ productId: other.pen.id, quantity: 1, price: 1 }] })).rejects.toThrow(/item list/);
    await expect(createEntry(f.ctx, other.sbi.id, { date: d("2026-12-10"), items: [{ productId: f.pen.id, quantity: 1, price: 1 }] })).rejects.toThrow(/Customer not found/);
  });

  it("generates one consolidated invoice with correct GST, deducting stock exactly once", async () => {
    const entries = await fourEntries(f);
    const ids = entries.map((e) => e.id);
    const preview = await previewInvoice(f.ctx, f.sbi.id, ids);
    const { invoice } = await generateInvoice(f.ctx, f.sbi.id, { entryIds: ids, invoiceDate: d("2026-12-15") });

    // Pen 200 +18% -> 36; Register 500 +12% -> 60; Paper 1250 incl. 12% -> taxable 1116.07, tax 133.93;
    // Folder 400 +18% -> 72. Taxable 2216.07, tax 301.93 -> 2518.00 (intra-state: CGST = SGST)
    expect(invoice.invoiceNo).toBe("INV-0001");
    expect(invoice.docType).toBe("SALE_INVOICE");
    expect(money(invoice.taxableAmount)).toBe("2216.07");
    expect(money(invoice.cgst)).toBe(money(invoice.sgst));
    expect(money(invoice.igst)).toBe("0.00");
    expect(money(invoice.total)).toBe("2518.00");
    expect(preview.totals.total).toBe(money(invoice.total));
    expect(preview.totals.taxable).toBe(money(invoice.taxableAmount));
    expect(invoice.department).toBe("Main Branch");
    expect(invoice.notes).toContain("10 Dec 2026");
    expect(invoice.invoiceDate.toISOString()).toBe(d("2026-12-15").toISOString());

    const items = await prisma.saleInvoiceItem.findMany({ where: { invoiceId: invoice.id } });
    expect(items).toHaveLength(4);
    expect(await stock(f.pen.id)).toBe(80);
    expect(await stock(f.register.id)).toBe(90);
    expect(await stock(f.paper.id)).toBe(95);
    expect(await stock(f.folder.id)).toBe(80);
    expect(await prisma.stockTransaction.count({ where: { product: { businessId: f.business.id } } })).toBe(4);

    expect((await partyBalances(f.business.id)).get(f.sbi.id)!.toFixed(2)).toBe("2518.00");
    const ledger = await customerLedger(f.business.id, f.sbi.id);
    expect(ledger.pendingCount).toBe(0);
    expect(ledger.entries.every((e) => e.status === "BILLED" && e.invoiceId === invoice.id)).toBe(true);
    // Original dates are kept
    expect(ledger.entries.map((e) => e.entryDate.toISOString().slice(0, 10)).sort()).toEqual(["2026-12-10", "2026-12-11", "2026-12-12", "2026-12-14"]);
  });

  it("combines the same item at the same price into one invoice line", async () => {
    const a = await createEntry(f.ctx, f.sbi.id, { date: d("2026-12-10"), items: [{ productId: f.pen.id, quantity: 20, price: 10 }] });
    const b = await createEntry(f.ctx, f.sbi.id, { date: d("2026-12-11"), items: [{ productId: f.pen.id, quantity: 5, price: 10 }, { productId: f.pen.id, quantity: 1, price: 12 }] });
    const { invoice } = await generateInvoice(f.ctx, f.sbi.id, { entryIds: [a.id, b.id], invoiceDate: d("2026-12-15") });
    const items = await prisma.saleInvoiceItem.findMany({ where: { invoiceId: invoice.id }, orderBy: { rate: "asc" } });
    expect(items.map((i) => [money(i.quantity), money(i.rate)])).toEqual([["25.00", "10.00"], ["1.00", "12.00"]]);
    expect(await stock(f.pen.id)).toBe(74);
  });

  it("supports partial billing; unselected entries stay pending and editable", async () => {
    const entries = await fourEntries(f);
    const { invoice } = await generateInvoice(f.ctx, f.sbi.id, { entryIds: [entries[0].id, entries[2].id], invoiceDate: d("2026-12-15") });
    const ledger = await customerLedger(f.business.id, f.sbi.id);
    expect(ledger.pendingCount).toBe(2);
    expect(ledger.entries.filter((e) => e.status === "BILLED").map((e) => e.id).sort()).toEqual([entries[0].id, entries[2].id].sort());
    expect(await stock(f.register.id)).toBe(100);
    await updateEntry(f.ctx, entries[1].id, { date: d("2026-12-11"), items: [{ productId: f.register.id, quantity: 12, price: 50 }] });

    const second = await generateInvoice(f.ctx, f.sbi.id, { entryIds: [entries[1].id, entries[3].id], invoiceDate: d("2026-12-16") });
    expect(second.invoice.invoiceNo).toBe("INV-0002");
    expect(invoice.invoiceNo).toBe("INV-0001");
    expect(await stock(f.register.id)).toBe(88);
  });

  it("never bills an entry twice, including two bills generated at the same moment", async () => {
    const entries = await fourEntries(f);
    const ids = entries.map((e) => e.id);
    const results = await Promise.allSettled([
      generateInvoice(f.ctx, f.sbi.id, { entryIds: ids, invoiceDate: d("2026-12-15") }),
      generateInvoice(f.ctx, f.sbi.id, { entryIds: ids, invoiceDate: d("2026-12-15") }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(String(rejected.reason.message)).toMatch(/already billed/);
    expect(await prisma.saleInvoice.count({ where: { businessId: f.business.id } })).toBe(1);
    expect(await stock(f.pen.id)).toBe(80);

    // A later attempt is refused too, and so is editing or deleting a billed entry
    await expect(generateInvoice(f.ctx, f.sbi.id, { entryIds: [ids[0]], invoiceDate: d("2026-12-16") })).rejects.toThrow(/already billed/);
    await expect(updateEntry(f.ctx, ids[0], { date: d("2026-12-10"), items: [{ productId: f.pen.id, quantity: 1, price: 1 }] })).rejects.toThrow(/already billed/);
    await expect(deleteEntry(f.ctx, ids[0])).rejects.toThrow(/already billed/);
    // The failed attempts used no invoice number
    const seq = await prisma.invoiceSequence.findMany({ where: { businessId: f.business.id } });
    expect(seq.map((s) => s.lastNumber)).toEqual([1]);
  });

  it("returns the same invoice when the same form is submitted twice", async () => {
    const entries = await fourEntries(f);
    const token = crypto.randomUUID();
    const input = { entryIds: entries.map((e) => e.id), invoiceDate: d("2026-12-15"), clientToken: token };
    const [a, b] = await Promise.all([generateInvoice(f.ctx, f.sbi.id, input), generateInvoice(f.ctx, f.sbi.id, input)]);
    expect(a.invoice.id).toBe(b.invoice.id);
    expect([a.duplicate, b.duplicate].filter(Boolean)).toHaveLength(1);
    expect(await prisma.saleInvoice.count({ where: { businessId: f.business.id } })).toBe(1);
  });

  it("rolls everything back when the invoice cannot be saved: entries stay pending, no number used", async () => {
    const e = await createEntry(f.ctx, f.sbi.id, { date: d("2026-12-10"), items: [{ productId: f.pen.id, quantity: 500, price: 10 }] });
    await prisma.businessSettings.update({ where: { businessId: f.business.id }, data: { negativeStockPolicy: "PREVENT" } });
    const ctx = { ...f.ctx, business: await prisma.business.findUniqueOrThrow({ where: { id: f.business.id }, include: { settings: true } }) };
    await expect(generateInvoice(ctx, f.sbi.id, { entryIds: [e.id], invoiceDate: d("2026-12-15") })).rejects.toThrow(/Insufficient stock/);
    expect(await prisma.saleInvoice.count({ where: { businessId: f.business.id } })).toBe(0);
    expect(await prisma.invoiceSequence.count({ where: { businessId: f.business.id } })).toBe(0);
    expect(await stock(f.pen.id)).toBe(100);
    expect((await customerLedger(f.business.id, f.sbi.id)).pendingCount).toBe(1);
  });

  it("returns entries to pending when their invoice is cancelled, and they can be billed again", async () => {
    const entries = await fourEntries(f);
    const ids = entries.map((e) => e.id);
    const { invoice } = await generateInvoice(f.ctx, f.sbi.id, { entryIds: ids, invoiceDate: d("2026-12-15") });
    await cancelDocument(f.ctx, "SALE_INVOICE", invoice.id, "wrong date");
    expect(await stock(f.pen.id)).toBe(100);
    expect((await customerLedger(f.business.id, f.sbi.id)).pendingCount).toBe(4);
    expect((await partyBalances(f.business.id)).get(f.sbi.id)!.toFixed(2)).toBe("0.00");

    const again = await generateInvoice(f.ctx, f.sbi.id, { entryIds: ids, invoiceDate: d("2026-12-16") });
    expect(again.invoice.invoiceNo).toBe("INV-0002");
    expect(await stock(f.pen.id)).toBe(80);
    expect((await customerLedger(f.business.id, f.sbi.id)).pendingCount).toBe(0);
  });

  it("uses IGST for an inter-state customer and refuses entries of another customer", async () => {
    const e = await createEntry(f.ctx, f.delhi.id, { date: d("2026-12-10"), items: [{ productId: f.pen.id, quantity: 10, price: 10 }] });
    const sbiEntry = await createEntry(f.ctx, f.sbi.id, { date: d("2026-12-10"), items: [{ productId: f.pen.id, quantity: 1, price: 10 }] });
    await expect(generateInvoice(f.ctx, f.delhi.id, { entryIds: [e.id, sbiEntry.id], invoiceDate: d("2026-12-15") })).rejects.toThrow(/not found for this customer/);
    const { invoice } = await generateInvoice(f.ctx, f.delhi.id, { entryIds: [e.id], invoiceDate: d("2026-12-15") });
    expect(invoice.taxType).toBe("INTER_STATE");
    expect(money(invoice.igst)).toBe("18.00");
    expect(money(invoice.cgst)).toBe("0.00");
  });

  it("leaves ordinary invoices working exactly as before", async () => {
    await fourEntries(f);
    const { document } = await saveDocument(f.ctx, "SALE_INVOICE", {
      partyId: f.sbi.id,
      items: [{ productId: f.pen.id, productName: "Pen", quantity: 3, unitPrice: 10, priceType: "EXCLUSIVE", discountValue: 0, discountType: "PERCENTAGE", gstRate: 0 }],
    });
    expect(document.invoiceNo).toBe("INV-0001");
    expect(money(document.total)).toBe("35.00");
    expect(await stock(f.pen.id)).toBe(97);
    expect((await customerLedger(f.business.id, f.sbi.id)).pendingCount).toBe(4);
  });
});
