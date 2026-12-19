import crypto from "node:crypto";
import type { Request, Response } from "express";
import { z } from "zod";
import { AppError } from "../middleware/errorHandler";
import {
  createEntry,
  customerLedger,
  deleteEntry,
  generateInvoice,
  getEntry,
  ledgerCustomers,
  previewInvoice,
  updateEntry,
} from "../services/ledger/ledgerService";
import type { LedgerItemInput } from "../services/ledger/ledgerService";
import { prisma } from "../lib/prisma";

const ctxOf = (req: Request, res: Response) => ({ business: res.locals.business, userId: req.session.userId });

/** "YYYY-MM-DD" from a date input, stored as midnight UTC like invoice dates entered in forms. */
const dateField = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a valid date")
  .transform((v) => new Date(`${v}T00:00:00.000Z`))
  .refine((v) => !Number.isNaN(v.getTime()), "Choose a valid date");

const entrySchema = z.object({
  date: dateField,
  note: z.string().trim().max(300, "Note is too long").optional(),
  itemsJson: z.string().min(2, "Add at least one item"),
});

function parseItems(json: string): LedgerItemInput[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new AppError("The item list could not be read. Please try again.", 422);
  }
  const parsed = z
    .array(z.object({ productId: z.string().min(1, "Pick every item from your item list"), quantity: z.union([z.string(), z.number()]), price: z.union([z.string(), z.number()]) }))
    .safeParse(raw);
  if (!parsed.success) throw new AppError(parsed.error.errors[0]?.message ?? "Check the items", 422);
  return parsed.data.map((i) => ({ productId: i.productId, quantity: String(i.quantity).trim() || "0", price: String(i.price).trim() || "0" }));
}

function today(): string {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

// ---------- Pages ----------

export async function ledgerHome(_req: Request, res: Response) {
  const customers = await ledgerCustomers(res.locals.business.id);
  const withPending = customers.filter((c) => c.pendingEntries > 0);
  res.render("ledger/index", {
    title: "Customer Ledger",
    activeNav: "ledger",
    customers,
    pendingCustomers: withPending.length,
    pendingEntries: withPending.reduce((s, c) => s + c.pendingEntries, 0),
    pendingAmount: withPending.reduce((s, c) => s + Number(c.pendingAmount), 0),
  });
}

export async function customerPage(req: Request, res: Response) {
  const { from, to, status } = req.query as Record<string, string>;
  const okDate = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "");
  const f = { from: okDate(from), to: okDate(to), status: status === "BILLED" || status === "ALL" ? status : status === "PENDING" ? "PENDING" : "" };
  const data = await customerLedger(res.locals.business.id, req.params.customerId, {
    from: f.from ? new Date(`${f.from}T00:00:00.000Z`) : undefined,
    to: f.to ? new Date(`${f.to}T23:59:59.999Z`) : undefined,
    status: (f.status || "ALL") as "PENDING" | "BILLED" | "ALL",
  });
  res.render("ledger/customer", { title: `${data.customer.name} · Ledger`, activeNav: "ledger", ...data, filters: f });
}

async function renderForm(
  req: Request,
  res: Response,
  opts: { customerId: string; entryId?: string; values: { date: string; note: string; items: unknown[] }; errors: string[] | null; status?: number }
) {
  const customer = await prisma.customer.findFirst({ where: { id: opts.customerId, businessId: res.locals.business.id } });
  if (!customer) throw new AppError("Customer not found", 404);
  res.status(opts.status ?? 200).render("ledger/form", {
    title: opts.entryId ? "Edit ledger entry" : "Add sale to ledger",
    activeNav: "ledger",
    customer,
    entryId: opts.entryId ?? null,
    values: opts.values,
    errors: opts.errors,
  });
}

export async function showNewEntry(req: Request, res: Response) {
  await renderForm(req, res, { customerId: req.params.customerId, values: { date: today(), note: "", items: [] }, errors: null });
}

export async function showEditEntry(req: Request, res: Response) {
  const entry = await getEntry(res.locals.business.id, req.params.id);
  if (entry.invoice && entry.invoice.status === "ACTIVE") {
    req.session.flash = { type: "danger", message: `This entry is billed on ${entry.invoice.invoiceNo} and cannot be changed.` };
    return res.redirect(`/ledger/customer/${entry.customerId}`);
  }
  await renderForm(req, res, {
    customerId: entry.customerId,
    entryId: entry.id,
    values: {
      date: entry.entryDate.toISOString().slice(0, 10),
      note: entry.note ?? "",
      items: entry.items.map((i) => ({
        productId: i.productId,
        productName: i.productName,
        unit: i.unit ?? "",
        quantity: i.quantity.toString(),
        price: i.price.toString(),
        priceType: i.product.priceType,
      })),
    },
    errors: null,
  });
}

/** Re-shows the form after an error with what the user typed (items as sent by the page) */
function echoValues(body: Record<string, unknown>) {
  let items: unknown[] = [];
  try {
    const parsed = JSON.parse(String(body.itemsJson ?? "[]"));
    if (Array.isArray(parsed)) items = parsed;
  } catch {
    /* keep empty */
  }
  return { date: String(body.date ?? today()), note: String(body.note ?? ""), items };
}

export async function saveEntry(req: Request, res: Response) {
  const editing = !!req.params.id;
  const existing = editing ? await getEntry(res.locals.business.id, req.params.id) : null;
  const customerId = existing ? existing.customerId : req.params.customerId;
  try {
    const parsed = entrySchema.safeParse(req.body);
    if (!parsed.success) throw new AppError(parsed.error.errors[0]?.message ?? "Check the form", 422);
    const input = { date: parsed.data.date, note: parsed.data.note, items: parseItems(parsed.data.itemsJson) };
    if (existing) await updateEntry(ctxOf(req, res), existing.id, input);
    else await createEntry(ctxOf(req, res), customerId, input);
    req.session.flash = { type: "success", message: editing ? "Ledger entry updated." : "Sale added to the ledger." };
    if (!editing && req.body.next === "another") return res.redirect(`/ledger/customer/${customerId}/new`);
    res.redirect(`/ledger/customer/${customerId}`);
  } catch (err) {
    if (!(err instanceof AppError) || err.status >= 500) throw err;
    if (err.status === 409 && existing) {
      req.session.flash = { type: "danger", message: err.message };
      return res.redirect(`/ledger/customer/${customerId}`);
    }
    await renderForm(req, res, { customerId, entryId: existing?.id, values: echoValues(req.body), errors: [err.message], status: 422 });
  }
}

export async function removeEntry(req: Request, res: Response) {
  const entry = await getEntry(res.locals.business.id, req.params.id);
  try {
    await deleteEntry(ctxOf(req, res), entry.id);
    req.session.flash = { type: "success", message: "Ledger entry deleted." };
  } catch (err) {
    if (!(err instanceof AppError) || err.status >= 500) throw err;
    req.session.flash = { type: "danger", message: err.message };
  }
  res.redirect(`/ledger/customer/${entry.customerId}`);
}

export async function showGenerate(req: Request, res: Response) {
  const data = await customerLedger(res.locals.business.id, req.params.customerId, { status: "PENDING" });
  const entries = [...data.entries].sort((a, b) => a.entryDate.getTime() - b.entryDate.getTime() || a.createdAt.getTime() - b.createdAt.getTime());
  res.render("ledger/generate", {
    title: `Generate invoice · ${data.customer.name}`,
    activeNav: "ledger",
    customer: data.customer,
    entries,
    pendingAmount: data.pendingAmount,
    invoiceDate: today(),
    clientToken: crypto.randomUUID(),
    errors: null,
  });
}

const generateSchema = z.object({
  invoiceDate: dateField,
  section: z.string().trim().max(100).optional(),
  department: z.string().trim().max(100).optional(),
  clientToken: z.string().trim().max(64).optional(),
});

function selectedIds(body: Record<string, unknown>): string[] {
  const raw = body.entryIds;
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : typeof raw === "object" ? Object.values(raw as object) : [raw];
  return list.map(String).filter(Boolean);
}

export async function generate(req: Request, res: Response) {
  const customerId = req.params.customerId;
  try {
    const parsed = generateSchema.safeParse(req.body);
    if (!parsed.success) throw new AppError(parsed.error.errors[0]?.message ?? "Check the form", 422);
    const { invoice, duplicate } = await generateInvoice(ctxOf(req, res), customerId, {
      entryIds: selectedIds(req.body),
      invoiceDate: parsed.data.invoiceDate,
      section: parsed.data.section ?? null,
      department: parsed.data.department ?? null,
      clientToken: parsed.data.clientToken,
    });
    req.session.flash = {
      type: duplicate ? "info" : "success",
      message: duplicate ? `${invoice.invoiceNo} was already created.` : `Invoice ${invoice.invoiceNo} created from the ledger.`,
    };
    res.redirect(`/invoices/${invoice.id}`);
  } catch (err) {
    if (!(err instanceof AppError) || err.status >= 500) throw err;
    req.session.flash = { type: "danger", message: err.message };
    res.redirect(`/ledger/customer/${customerId}/invoice`);
  }
}

/** JSON: the invoice the selected entries would make (same calculation as saving). Changes nothing. */
export async function preview(req: Request, res: Response) {
  try {
    const result = await previewInvoice(ctxOf(req, res), req.params.customerId, selectedIds(req.body));
    res.json(result);
  } catch (err) {
    if (err instanceof AppError && err.status < 500) return res.status(err.status).json({ error: err.message });
    throw err;
  }
}
