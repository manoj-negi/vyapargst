import { Prisma } from "@prisma/client";
import type { LedgerEntry, LedgerItem, SaleInvoice } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { Decimal, round2, toDecimal } from "../../lib/decimal";
import { AppError } from "../../middleware/errorHandler";
import { writeAudit } from "../audit/audit";
import { computeDocument, saveDocument } from "../documents/documentService";
import type { ActionContext, DocumentLineInput } from "../documents/documentService";

/**
 * Customer ledger: a rough register of what a customer took on which date, kept until a bill is
 * made. Entries live only in LedgerEntry / LedgerItem and never touch stock, GST, payments, party
 * balances or reports. Generating an invoice hands the selected entries to the normal saveDocument,
 * so stock, GST, numbering and balances change once, by the existing invoice rules.
 *
 * Status is derived, never stored: an entry is PENDING while it has no invoice or its invoice was
 * cancelled, and BILLED while its invoice is active. Cancelling an invoice in the usual way
 * therefore returns its entries to pending without any change to the invoice code.
 */

type TxClient = Prisma.TransactionClient;

export type LedgerStatus = "PENDING" | "BILLED";

type EntryWithInvoice = LedgerEntry & { invoice: Pick<SaleInvoice, "id" | "invoiceNo" | "status"> | null };

export function entryStatus(entry: EntryWithInvoice): LedgerStatus {
  return entry.invoice && entry.invoice.status === "ACTIVE" ? "BILLED" : "PENDING";
}

/** Prisma filter for entries that are still pending */
export const PENDING_WHERE: Prisma.LedgerEntryWhereInput = {
  OR: [{ invoiceId: null }, { invoice: { status: "CANCELLED" } }],
};

export interface LedgerItemInput {
  productId: string;
  quantity: number | string;
  price: number | string;
}

export interface LedgerEntryInput {
  date: Date;
  note?: string | null;
  items: LedgerItemInput[];
}

function money(value: Decimal.Value): string {
  return toDecimal(value).toFixed(2);
}

async function loadCustomer(tx: TxClient | typeof prisma, businessId: string, customerId: string) {
  const customer = await tx.customer.findFirst({ where: { id: customerId, businessId } });
  if (!customer) throw new AppError("Customer not found", 404);
  return customer;
}

/** Checks the lines and takes name and unit from the product master (never from the browser). */
async function buildItems(tx: TxClient, businessId: string, items: LedgerItemInput[]) {
  if (!items.length) throw new AppError("Add at least one item", 422);
  if (items.length > 200) throw new AppError("An entry can have at most 200 items", 422);
  const ids = [...new Set(items.map((i) => i.productId))];
  const products = await tx.product.findMany({ where: { businessId, id: { in: ids } }, include: { unit: true } });

  return items.map((item, position) => {
    const product = products.find((p) => p.id === item.productId);
    if (!product) throw new AppError("Pick every item from your item list", 422);
    let quantity: Decimal;
    let price: Decimal;
    try {
      quantity = toDecimal(item.quantity);
      price = toDecimal(item.price);
    } catch {
      throw new AppError(`Enter a valid quantity and price for "${product.name}"`, 422);
    }
    if (!quantity.isFinite() || !quantity.greaterThan(0)) throw new AppError(`Quantity for "${product.name}" must be more than 0`, 422);
    if (!price.isFinite() || price.lessThan(0)) throw new AppError(`Price for "${product.name}" cannot be negative`, 422);
    if (quantity.greaterThan("9999999999") || price.greaterThan("9999999999")) throw new AppError(`"${product.name}": the number is too large`, 422);
    const qty2 = quantity.toDecimalPlaces(2);
    const price2 = price.toDecimalPlaces(2);
    return {
      productId: product.id,
      productName: product.name,
      unit: product.unit?.name ?? null,
      quantity: qty2.toFixed(2),
      price: price2.toFixed(2),
      amount: round2(qty2.times(price2)).toFixed(2),
      position,
    };
  });
}

/** Locks the entries (FOR UPDATE) so concurrent edits, deletes and billing run one after another. */
async function lockEntries(tx: TxClient, businessId: string, ids: string[]) {
  if (!ids.length) return [];
  await tx.$queryRaw`SELECT id FROM "LedgerEntry" WHERE id IN (${Prisma.join(ids)}) AND "businessId" = ${businessId} FOR UPDATE`;
  return tx.ledgerEntry.findMany({
    where: { id: { in: ids }, businessId },
    include: { items: { orderBy: { position: "asc" } }, invoice: { select: { id: true, invoiceNo: true, status: true } } },
  });
}

function itemsSnapshot(items: Pick<LedgerItem, "productName" | "quantity" | "price">[]) {
  return items.map((i) => ({ item: i.productName, qty: i.quantity.toString(), price: i.price.toString() }));
}

export async function createEntry(ctx: ActionContext, customerId: string, input: LedgerEntryInput) {
  const businessId = ctx.business.id;
  return prisma.$transaction(async (tx) => {
    const customer = await loadCustomer(tx, businessId, customerId);
    const items = await buildItems(tx, businessId, input.items);
    const entry = await tx.ledgerEntry.create({
      data: {
        businessId,
        customerId: customer.id,
        entryDate: input.date,
        note: input.note?.trim() || null,
        items: { create: items },
      },
      include: { items: true },
    });
    await writeAudit(tx, {
      businessId,
      userId: ctx.userId,
      entity: "LEDGER_ENTRY",
      entityId: entry.id,
      action: "CREATE",
      detail: { customer: customer.name, date: entry.entryDate.toISOString(), items: itemsSnapshot(entry.items) },
    });
    return entry;
  });
}

export async function updateEntry(ctx: ActionContext, entryId: string, input: LedgerEntryInput) {
  const businessId = ctx.business.id;
  return prisma.$transaction(async (tx) => {
    const [existing] = await lockEntries(tx, businessId, [entryId]);
    if (!existing) throw new AppError("Ledger entry not found", 404);
    if (entryStatus(existing) === "BILLED") {
      throw new AppError(`This entry is already billed on ${existing.invoice!.invoiceNo} and cannot be changed.`, 409);
    }
    const items = await buildItems(tx, businessId, input.items);
    await tx.ledgerItem.deleteMany({ where: { entryId: existing.id } });
    const entry = await tx.ledgerEntry.update({
      where: { id: existing.id },
      data: { entryDate: input.date, note: input.note?.trim() || null, items: { create: items } },
      include: { items: true },
    });
    await writeAudit(tx, {
      businessId,
      userId: ctx.userId,
      entity: "LEDGER_ENTRY",
      entityId: entry.id,
      action: "UPDATE",
      detail: {
        previousDate: existing.entryDate.toISOString(),
        previousItems: itemsSnapshot(existing.items),
        newDate: entry.entryDate.toISOString(),
        newItems: itemsSnapshot(entry.items),
      },
    });
    return entry;
  });
}

export async function deleteEntry(ctx: ActionContext, entryId: string) {
  const businessId = ctx.business.id;
  return prisma.$transaction(async (tx) => {
    const [existing] = await lockEntries(tx, businessId, [entryId]);
    if (!existing) throw new AppError("Ledger entry not found", 404);
    if (entryStatus(existing) === "BILLED") {
      throw new AppError(`This entry is already billed on ${existing.invoice!.invoiceNo} and cannot be deleted.`, 409);
    }
    await tx.ledgerEntry.delete({ where: { id: existing.id } });
    await writeAudit(tx, {
      businessId,
      userId: ctx.userId,
      entity: "LEDGER_ENTRY",
      entityId: existing.id,
      action: "DELETE",
      detail: { customerId: existing.customerId, date: existing.entryDate.toISOString(), items: itemsSnapshot(existing.items) },
    });
    return existing;
  });
}

// ---------- Reading ----------

export async function getEntry(businessId: string, entryId: string) {
  const entry = await prisma.ledgerEntry.findFirst({
    where: { id: entryId, businessId },
    include: { items: { orderBy: { position: "asc" }, include: { product: { select: { priceType: true } } } }, invoice: { select: { id: true, invoiceNo: true, status: true } }, customer: true },
  });
  if (!entry) throw new AppError("Ledger entry not found", 404);
  return entry;
}

export interface LedgerCustomerRow {
  id: string;
  name: string;
  phone: string | null;
  section: string | null;
  department: string | null;
  billingAddress: string | null;
  pendingEntries: number;
  pendingAmount: Decimal;
  lastEntryDate: Date | null;
}

/** Customers (and parties that are both) with their pending count and amount. */
export async function ledgerCustomers(businessId: string): Promise<LedgerCustomerRow[]> {
  const [customers, pendingItems, lastDates] = await Promise.all([
    prisma.customer.findMany({
      where: { businessId, isActive: true, partyType: { in: ["CUSTOMER", "BOTH"] } },
      select: { id: true, name: true, phone: true, section: true, department: true, billingAddress: true },
      orderBy: { name: "asc" },
    }),
    prisma.ledgerEntry.findMany({
      where: { businessId, ...PENDING_WHERE },
      select: { customerId: true, items: { select: { amount: true } } },
    }),
    prisma.ledgerEntry.groupBy({ by: ["customerId"], where: { businessId }, _max: { entryDate: true } }),
  ]);
  const pending = new Map<string, { count: number; amount: Decimal }>();
  for (const e of pendingItems) {
    const row = pending.get(e.customerId) ?? { count: 0, amount: new Decimal(0) };
    row.count += 1;
    row.amount = e.items.reduce((s, i) => s.plus(toDecimal(i.amount)), row.amount);
    pending.set(e.customerId, row);
  }
  const last = new Map(lastDates.map((r) => [r.customerId, r._max.entryDate]));
  return customers.map((c) => ({
    ...c,
    pendingEntries: pending.get(c.id)?.count ?? 0,
    pendingAmount: pending.get(c.id)?.amount ?? new Decimal(0),
    lastEntryDate: last.get(c.id) ?? null,
  }));
}

export interface LedgerFilters {
  from?: Date;
  to?: Date;
  status?: "PENDING" | "BILLED" | "ALL";
}

export async function customerLedger(businessId: string, customerId: string, filters: LedgerFilters = {}) {
  const customer = await loadCustomer(prisma, businessId, customerId);
  const where: Prisma.LedgerEntryWhereInput = { businessId, customerId };
  if (filters.from || filters.to) where.entryDate = { ...(filters.from ? { gte: filters.from } : {}), ...(filters.to ? { lte: filters.to } : {}) };
  if (filters.status === "PENDING") Object.assign(where, PENDING_WHERE);
  if (filters.status === "BILLED") where.invoice = { status: "ACTIVE" };

  const entries = await prisma.ledgerEntry.findMany({
    where,
    include: { items: { orderBy: { position: "asc" } }, invoice: { select: { id: true, invoiceNo: true, status: true } } },
    orderBy: [{ entryDate: "desc" }, { createdAt: "desc" }],
    take: 1000,
  });
  const rows = entries.map((e) => ({
    ...e,
    status: entryStatus(e),
    total: e.items.reduce((s, i) => s.plus(toDecimal(i.amount)), new Decimal(0)),
  }));
  const sum = (status: LedgerStatus) => rows.filter((r) => r.status === status).reduce((s, r) => s.plus(r.total), new Decimal(0));
  return {
    customer,
    entries: rows,
    pendingAmount: sum("PENDING"),
    billedAmount: sum("BILLED"),
    pendingCount: rows.filter((r) => r.status === "PENDING").length,
  };
}

// ---------- Invoice generation ----------

/**
 * Invoice lines for the selected entries: the same item at the same price is combined into one
 * line. GST rate, HSN and the with/without-tax setting come from the item master, exactly as when
 * the item is added to a sale invoice by hand.
 */
function invoiceLines(entries: (LedgerEntry & { items: LedgerItem[] })[]): DocumentLineInput[] {
  const lines = new Map<string, DocumentLineInput & { qty: Decimal }>();
  const sorted = [...entries].sort((a, b) => a.entryDate.getTime() - b.entryDate.getTime() || a.createdAt.getTime() - b.createdAt.getTime());
  for (const entry of sorted) {
    for (const item of entry.items) {
      const key = `${item.productId}|${item.price.toString()}|${item.unit ?? ""}`;
      const line = lines.get(key);
      if (line) {
        line.qty = line.qty.plus(toDecimal(item.quantity));
        line.quantity = line.qty.toFixed(2);
      } else {
        lines.set(key, {
          productId: item.productId,
          productName: item.productName,
          unit: item.unit,
          quantity: toDecimal(item.quantity).toFixed(2),
          qty: toDecimal(item.quantity),
          unitPrice: item.price.toString(),
          // Replaced by the item master's setting (enrichLines in saveDocument / the preview below)
          priceType: "EXCLUSIVE",
          discountValue: "0",
          discountType: "PERCENTAGE",
          gstRate: "0",
        });
      }
    }
  }
  return [...lines.values()].map(({ qty: _qty, ...line }) => line);
}

function datesNote(entries: LedgerEntry[]): string {
  const fmt = new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "numeric" });
  const dates = [...new Set([...entries].sort((a, b) => a.entryDate.getTime() - b.entryDate.getTime()).map((e) => fmt.format(e.entryDate)))];
  return `Supplied on: ${dates.join(", ")}`;
}

/** The selected entries, checked to belong to the customer and still be pending; locked when tx is given. */
async function pendingSelection(tx: TxClient | null, businessId: string, customerId: string, entryIds: string[]) {
  const ids = [...new Set(entryIds.filter(Boolean))];
  if (!ids.length) throw new AppError("Select at least one entry to bill", 422);
  const entries = tx
    ? await lockEntries(tx, businessId, ids)
    : await prisma.ledgerEntry.findMany({
          where: { id: { in: ids }, businessId },
          include: { items: { orderBy: { position: "asc" } }, invoice: { select: { id: true, invoiceNo: true, status: true } } },
        });
  if (entries.length !== ids.length || entries.some((e) => e.customerId !== customerId)) {
    throw new AppError("Some selected entries were not found for this customer. Reload the page and try again.", 409);
  }
  const billed = entries.filter((e) => entryStatus(e) === "BILLED");
  if (billed.length) {
    const nos = [...new Set(billed.map((e) => e.invoice!.invoiceNo))].join(", ");
    throw new AppError(`Some selected entries are already billed (${nos}). Reload the page and try again.`, 409);
  }
  return entries;
}

/** Totals the invoice would have, using the same calculation as saving it. Changes nothing. */
export async function previewInvoice(ctx: ActionContext, customerId: string, entryIds: string[]) {
  const business = ctx.business;
  const customer = await loadCustomer(prisma, business.id, customerId);
  const entries = await pendingSelection(null, business.id, customerId, entryIds);
  const lines = invoiceLines(entries);
  const products = await prisma.product.findMany({
    where: { businessId: business.id, id: { in: lines.map((l) => l.productId!) } },
    include: { tax: true },
  });
  const enriched = lines.map((line) => {
    const p = products.find((x) => x.id === line.productId)!;
    return { ...line, productId: p.id, hsn: p.hsnCode, priceType: p.priceType, gstRate: p.tax ? p.tax.rate.toString() : "0" };
  });
  let computed;
  try {
    computed = computeDocument(business, customer.state, enriched, {});
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(err instanceof Error ? err.message : "Could not calculate the invoice", 422);
  }
  return {
    intraState: computed.intra,
    lines: enriched.map((l, i) => ({
      productName: l.productName,
      unit: l.unit,
      quantity: l.quantity,
      rate: l.unitPrice,
      priceType: l.priceType,
      gstRate: l.gstRate,
      taxable: money(computed.lineResults[i].taxableValue),
      total: money(computed.lineResults[i].total),
    })),
    totals: {
      taxable: money(computed.totals.taxableAmount),
      cgst: money(computed.totals.cgst),
      sgst: money(computed.totals.sgst),
      igst: money(computed.totals.igst),
      roundOff: money(computed.totals.roundOff),
      total: money(computed.totals.total),
    },
  };
}

export interface GenerateInvoiceInput {
  entryIds: string[];
  invoiceDate: Date;
  section?: string | null;
  department?: string | null;
  clientToken?: string | null;
}

/**
 * Creates one sale invoice from the selected pending entries and marks them billed, in a single
 * transaction: the entries are locked, re-checked as pending, the invoice is saved by the normal
 * saveDocument (numbering, GST, stock, settlement, audit) and the entries are linked to it. If any
 * step fails nothing is saved, no invoice number is used and the entries stay pending.
 */
export async function generateInvoice(ctx: ActionContext, customerId: string, input: GenerateInvoiceInput) {
  const business = ctx.business;
  if (input.clientToken) {
    const already = await prisma.saleInvoice.findUnique({ where: { clientToken: input.clientToken } });
    if (already) return { invoice: already, duplicate: true };
  }

  const run = () => prisma.$transaction(
    async (tx) => {
      const customer = await loadCustomer(tx, business.id, customerId);
      const entries = await pendingSelection(tx, business.id, customerId, input.entryIds);
      const { document } = await saveDocument(
        ctx,
        "SALE_INVOICE",
        {
          partyId: customer.id,
          date: input.invoiceDate,
          items: invoiceLines(entries),
          section: input.section ?? customer.section,
          department: input.department ?? customer.department,
          notes: datesNote(entries),
          clientToken: input.clientToken || null,
        },
        undefined,
        tx
      );
      const linked = await tx.ledgerEntry.updateMany({
        where: { id: { in: entries.map((e) => e.id) }, businessId: business.id, OR: [{ invoiceId: null }, { invoice: { status: "CANCELLED" } }] },
        data: { invoiceId: document.id },
      });
      if (linked.count !== entries.length) throw new AppError("Some entries were billed by someone else at the same time. Nothing was saved.", 409);

      await writeAudit(tx, {
        businessId: business.id,
        userId: ctx.userId,
        entity: "LEDGER_ENTRY",
        entityId: document.id,
        action: "BILL",
        detail: {
          invoiceNo: document.invoiceNo,
          entries: entries.map((e) => ({ id: e.id, date: e.entryDate.toISOString(), previousInvoice: e.invoice?.invoiceNo ?? null })),
        },
      });
      return document;
    },
    { timeout: 30000 }
  );
  try {
    return { invoice: await run(), duplicate: false };
  } catch (err) {
    // The same form sent twice at once: the second waits for the first, then finds its entries
    // billed. Answer with the invoice the first one created.
    if (input.clientToken) {
      const already = await prisma.saleInvoice.findUnique({ where: { clientToken: input.clientToken } });
      if (already) return { invoice: already, duplicate: true };
    }
    throw err;
  }
}
