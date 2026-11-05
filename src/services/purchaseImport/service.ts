import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Prisma, PurchaseImport } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../middleware/errorHandler";
import type { ActionContext } from "../documents/documentService";
import { detectFileType, UnsupportedFileError, type DetectedType } from "./fileTypes";
import { LIMITS, readDocument, type SourcePart } from "./readers";
import { ExtractionError, ExtractorNotConfiguredError, getBillExtractor } from "./extractor";
import { DraftSchema, type Draft, type DraftRow, type ExtractedBill } from "./schema";
import { blankRow, detectHeader, guessDocumentKind, rowsFromTable, type ColumnMap } from "./tableMapper";
import { findSupplier, matchRow, stateFromGstin } from "./review";

/** Supplier documents live here: inside public/uploads so backups include them, but never served publicly (see app.ts) */
export const DOCS_DIR = path.join(__dirname, "../../../public/uploads/purchase-docs");

export interface UploadedFile {
  path: string;
  originalname: string;
  size: number;
}

/** Stores the uploaded files and creates one import (all files = one bill) or one per file. Nothing else changes. */
export async function createImports(ctx: ActionContext, files: UploadedFile[], grouping: "one" | "separate"): Promise<string[]> {
  if (!files.length) throw new AppError("Choose at least one file.", 422);
  if (files.length > LIMITS.files) throw new AppError(`Upload at most ${LIMITS.files} files at a time.`, 422);
  if (files.reduce((n, f) => n + f.size, 0) > LIMITS.totalBytes) throw new AppError(`The files together are larger than ${LIMITS.totalBytes / 1024 / 1024} MB.`, 422);
  await fs.mkdir(DOCS_DIR, { recursive: true });
  const prepared: { file: UploadedFile; type: DetectedType; sha256: string; data: Buffer }[] = [];
  const problems: string[] = [];
  for (const file of files) {
    const data = await fs.readFile(file.path);
    if (data.length > LIMITS.fileBytes) { problems.push(`"${file.originalname}" is larger than ${LIMITS.fileBytes / 1024 / 1024} MB.`); continue; }
    try {
      prepared.push({ file, type: await detectFileType(data, file.originalname), sha256: crypto.createHash("sha256").update(data).digest("hex"), data });
    } catch (err) {
      if (err instanceof UnsupportedFileError) problems.push(err.message);
      else throw err;
    }
  }
  await Promise.all(files.map((f) => fs.unlink(f.path).catch(() => {})));
  // Nothing is skipped silently: one unsupported file stops the upload with the reason
  if (problems.length) throw new AppError(problems.join(" "), 422);

  const groups = grouping === "one" ? [prepared] : prepared.map((p) => [p]);
  const ids: string[] = [];
  for (const group of groups) {
    const imp = await prisma.purchaseImport.create({ data: { businessId: ctx.business.id, createdById: ctx.userId ?? null, status: "UPLOADED" } });
    for (const [position, p] of group.entries()) {
      const storedName = `${imp.id}-${position}${extFor(p.type)}`;
      await fs.writeFile(path.join(DOCS_DIR, storedName), p.data);
      await prisma.purchaseImportFile.create({
        data: { importId: imp.id, storedName, originalName: p.file.originalname.slice(0, 200), detectedType: p.type.kind, mimeType: p.type.mime, size: p.data.length, sha256: p.sha256, position },
      });
    }
    ids.push(imp.id);
  }
  return ids;
}

function extFor(t: DetectedType): string {
  return `.${t.kind === "jpeg" ? "jpg" : t.kind}`;
}

export async function getImport(businessId: string, id: string) {
  const imp = await prisma.purchaseImport.findFirst({ where: { id, businessId }, include: { files: { orderBy: { position: "asc" } }, purchase: { select: { id: true, invoiceNo: true, status: true } } } });
  if (!imp) throw new AppError("Import not found", 404);
  return imp;
}

/**
 * Reads the files and prepares the draft. Tables that can be read deterministically become rows
 * directly; anything else goes to the configured AI extractor. Without one, the import says
 * "AI setup required" and keeps what was read (tables can still be mapped by hand). Changes only
 * this import.
 */
export async function extractImport(ctx: ActionContext, id: string): Promise<PurchaseImport> {
  const imp = await getImport(ctx.business.id, id);
  if (["POSTING", "POSTED", "DISCARDED"].includes(imp.status)) throw new AppError("This import is already finished.", 409);
  await prisma.purchaseImport.update({ where: { id }, data: { status: "EXTRACTING", error: null } });

  const parts: SourcePart[] = [];
  const warnings: string[] = [];
  try {
    for (const f of imp.files) {
      const data = await fs.readFile(path.join(DOCS_DIR, f.storedName));
      const res = await readDocument({ id: f.id, data, name: f.originalName, type: { kind: f.detectedType as DetectedType["kind"], mime: f.mimeType, label: f.detectedType }, rotation: f.rotation });
      parts.push(...res.parts);
      warnings.push(...res.warnings);
      if (res.pageCount && res.pageCount !== f.pageCount) await prisma.purchaseImportFile.update({ where: { id: f.id }, data: { pageCount: res.pageCount } });
    }
  } catch (err) {
    const message = err instanceof UnsupportedFileError ? err.message : "A file could not be read. Check that it opens on your computer, then retry.";
    return prisma.purchaseImport.update({ where: { id }, data: { status: "FAILED", error: message } });
  }

  const sourceData = summariseParts(parts, warnings);
  const allText = parts.map((p) => (p.type === "text" ? p.text : p.type === "pdf" ? p.text : p.type === "table" ? p.rows.flat().join(" ") : "")).join("\n");
  const tables = parts.map((p, i) => ({ p, i })).filter((x) => x.p.type === "table") as { p: Extract<SourcePart, { type: "table" }>; i: number }[];
  const visual = parts.some((p) => p.type === "pdf" || p.type === "image");

  // 1. A clear item table (spreadsheets, Word/ODT/PowerPoint tables) is read without AI
  if (!visual) {
    const best = tables.map((t) => ({ t, h: detectHeader(t.p.rows) })).find((x) => x.h.confident);
    if (best) {
      const rows = rowsFromTable(best.t.p.rows, best.h.headerRow, best.h.columns);
      if (rows.length) {
        const draft = await prefill(ctx, emptyDraft(guessDocumentKind(allText), rows, { partIndex: best.t.i, headerRow: best.h.headerRow, columns: best.h.columns as Record<string, number | null> }));
        return prisma.purchaseImport.update({ where: { id }, data: { status: "DRAFT", extractor: "table", sourceData: sourceData as Prisma.InputJsonValue, draft: draft as unknown as Prisma.InputJsonValue } });
      }
    }
  }

  // 2. Otherwise the AI extractor reads the layout (PDFs, photos, free-form documents)
  const extractor = getBillExtractor();
  if (!extractor) {
    const draft = emptyDraft(guessDocumentKind(allText), [], null);
    return prisma.purchaseImport.update({
      where: { id },
      data: { status: "NEEDS_SETUP", extractor: null, sourceData: sourceData as Prisma.InputJsonValue, draft: draft as unknown as Prisma.InputJsonValue, error: null },
    });
  }
  try {
    const extracted = await extractor.extract(parts);
    const draft = await prefill(ctx, draftFromExtracted(extracted));
    return prisma.purchaseImport.update({
      where: { id },
      data: { status: "DRAFT", extractor: extractor.id, sourceData: sourceData as Prisma.InputJsonValue, extracted: extracted as unknown as Prisma.InputJsonValue, draft: draft as unknown as Prisma.InputJsonValue, documentKind: extracted.document_kind },
    });
  } catch (err) {
    if (err instanceof ExtractorNotConfiguredError) {
      return prisma.purchaseImport.update({ where: { id }, data: { status: "NEEDS_SETUP", error: err.message, sourceData: sourceData as Prisma.InputJsonValue } });
    }
    // Only the message is kept: never the document or the provider's raw response
    const message = err instanceof ExtractionError ? err.message : "Reading the bill failed. Retry, or enter the lines by hand.";
    if (!(err instanceof ExtractionError)) console.error(`Purchase import ${id}: extraction failed (${err instanceof Error ? err.name : "error"})`);
    return prisma.purchaseImport.update({ where: { id }, data: { status: "FAILED", error: message, sourceData: sourceData as Prisma.InputJsonValue } });
  }
}

/** What the files contained, for the review screen (no binary data, text capped) */
function summariseParts(parts: SourcePart[], warnings: string[]) {
  return {
    warnings,
    parts: parts.map((p) =>
      p.type === "table"
        ? { type: "table", fileId: p.fileId, source: p.source, hidden: !!p.hidden, rows: p.rows.slice(0, 400).map((r) => r.slice(0, 40)) }
        : p.type === "text"
          ? { type: "text", fileId: p.fileId, source: p.source, text: p.text.slice(0, 20000) }
          : p.type === "pdf"
            ? { type: "pdf", fileId: p.fileId, pageCount: p.pageCount, scanned: p.scanned, text: p.text.slice(0, 20000) }
            : { type: "image", fileId: p.fileId, source: p.source }
    ),
  };
}

export function emptyDraft(kind: Draft["documentKind"], rows: DraftRow[], tableSource: Draft["tableSource"]): Draft {
  return {
    documentKind: kind,
    supplierId: null,
    supplier: { name: "", address: null, gstin: null, phone: null, email: null, state: null },
    invoiceNo: null,
    invoiceDate: null,
    dueDate: null,
    paymentTerms: null,
    invoiceDiscountAmount: null,
    chargesAmount: null,
    chargesGstRate: null,
    chargesLabel: null,
    roundOff: null,
    extractedTotals: { taxable: null, tax: null, grand: null },
    uncertain: [],
    notes: [],
    rows,
    acknowledged: { totalsMismatch: false, duplicateBill: false },
    tableSource,
  };
}

export function draftFromExtracted(x: ExtractedBill): Draft {
  const sum = (...v: (number | null)[]) => (v.every((n) => n === null) ? null : v.reduce<number>((s, n) => s + (n ?? 0), 0));
  const rows = x.items.map((it) =>
    blankRow({
      description: it.description.slice(0, 300),
      supplierCode: it.supplier_item_code,
      barcode: it.barcode,
      hsn: it.hsn_sac ? it.hsn_sac.replace(/\D/g, "").slice(0, 8) || null : null,
      quantity: it.quantity,
      freeQuantity: it.free_quantity,
      unit: it.unit,
      packNote: it.pack_size,
      rate: it.rate,
      rateIncludesTax: it.rate_includes_tax === true,
      discountPercent: it.discount_percent,
      discountAmount: it.discount_amount,
      gstRate: it.gst_rate,
      extractedLineTotal: it.line_total,
      uncertain: [...it.uncertain_fields, ...(it.rate_includes_tax === null ? ["whether the rate includes tax"] : [])].slice(0, 30),
    })
  );
  return {
    ...emptyDraft(x.document_kind, rows, null),
    supplier: { name: x.supplier.name ?? "", address: x.supplier.address, gstin: x.supplier.gstin?.toUpperCase().replace(/\s/g, "") ?? null, phone: x.supplier.phone, email: x.supplier.email, state: stateFromGstin(x.supplier.gstin) },
    invoiceNo: x.invoice_number,
    invoiceDate: /^\d{4}-\d{2}-\d{2}$/.test(x.invoice_date ?? "") ? x.invoice_date : null,
    dueDate: /^\d{4}-\d{2}-\d{2}$/.test(x.due_date ?? "") ? x.due_date : null,
    paymentTerms: x.payment_terms,
    invoiceDiscountAmount: x.invoice_discount_amount,
    chargesAmount: sum(x.delivery_charges, x.other_charges),
    chargesGstRate: x.charges_gst_rate,
    chargesLabel: x.delivery_charges ? "Delivery charges" : x.other_charges ? "Other charges" : null,
    roundOff: x.round_off,
    extractedTotals: { taxable: x.taxable_total, tax: sum(x.cgst_total, x.sgst_total, x.igst_total), grand: x.grand_total },
    uncertain: x.uncertain_fields.slice(0, 40),
    notes: x.review_notes.slice(0, 30),
  };
}

/** Picks the supplier (GSTIN, then exact name) and pre-matches rows: remembered/code matches are set, name matches are suggestions to confirm */
async function prefill(ctx: ActionContext, draft: Draft): Promise<Draft> {
  const found = await findSupplier(ctx.business.id, draft.supplier);
  const supplierId = found.match?.id ?? null;
  const [products, maps] = await Promise.all([
    prisma.product.findMany({ where: { businessId: ctx.business.id, isActive: true }, include: { tax: true, unit: true, secondaryUnit: true } }),
    supplierId ? prisma.supplierItemMap.findMany({ where: { businessId: ctx.business.id, supplierId } }) : Promise.resolve([]),
  ]);
  const rows = draft.rows.map((row) => {
    const m = matchRow(row, products, maps);
    return {
      ...row,
      productId: m.productId,
      matchConfirmed: m.status === "remembered" || m.status === "code",
      unitFactor: row.unitFactor ?? m.unitFactor,
      newProduct: { name: row.description, unitName: row.unit || "Pieces", hsn: row.hsn, gstRate: row.gstRate, salePrice: null },
    };
  });
  return { ...draft, supplierId, rows };
}

export async function saveDraft(ctx: ActionContext, id: string, input: unknown): Promise<Draft> {
  const imp = await getImport(ctx.business.id, id);
  if (!["DRAFT", "NEEDS_SETUP", "FAILED"].includes(imp.status)) throw new AppError("This import can no longer be changed.", 409);
  const parsed = DraftSchema.safeParse(input);
  if (!parsed.success) throw new AppError("The draft could not be saved: some values are not valid.", 422);
  await prisma.purchaseImport.update({ where: { id }, data: { draft: parsed.data as unknown as Prisma.InputJsonValue, status: imp.status === "FAILED" ? "DRAFT" : imp.status } });
  return parsed.data;
}

/** Re-reads rows from a chosen table with the header row and column mapping the user picked */
export async function remapTable(ctx: ActionContext, id: string, partIndex: number, headerRow: number, columns: ColumnMap, current: Draft): Promise<Draft> {
  const imp = await getImport(ctx.business.id, id);
  const parts = ((imp.sourceData as { parts?: { type: string; rows?: string[][] }[] } | null)?.parts ?? []);
  const table = parts[partIndex];
  if (!table || table.type !== "table" || !table.rows) throw new AppError("That table is not part of this import.", 422);
  const rows = rowsFromTable(table.rows, headerRow, columns);
  return prefill(ctx, { ...current, rows, tableSource: { partIndex, headerRow, columns: columns as Record<string, number | null> } });
}

export async function setRotation(businessId: string, importId: string, fileId: string, rotation: number) {
  await getImport(businessId, importId);
  await prisma.purchaseImportFile.updateMany({ where: { id: fileId, importId }, data: { rotation: ((Math.round(rotation / 90) * 90) % 360 + 360) % 360 } });
}

export async function discardImport(businessId: string, id: string) {
  const imp = await getImport(businessId, id);
  if (["POSTING", "POSTED"].includes(imp.status)) throw new AppError("A confirmed import cannot be discarded; cancel the purchase bill instead.", 409);
  // The record and files are kept (history, backups); it just leaves the list
  await prisma.purchaseImport.update({ where: { id }, data: { status: "DISCARDED" } });
}
