/**
 * Zero-dependency PDF generation (Directive 007A).
 * Library assessment: pdf-lib/jsPDF would add a new dependency whose
 * install/audit could not be verified in this environment (registry
 * policy blocks local npm audit/install of new packages); a small
 * purpose-built writer keeps bundle impact ~0, has no supply-chain
 * surface, and produces real PDF 1.4 files with selectable text
 * (standard Helvetica, WinAnsi). Trade-off: no embedded fonts/images,
 * rupee sign rendered as "Rs." (Helvetica has no U+20B9 glyph).
 * GST compliance and physical printer compatibility are NOT claimed.
 */
import type { CreditNote, PosInvoice } from "./index";

export type PdfLayout = "a4" | "receipt58" | "receipt80";

const PAGE: Record<PdfLayout, { width: number; height: number | null; margin: number; font: number; leading: number }> = {
  a4: { width: 595.28, height: 841.89, margin: 48, font: 10, leading: 14 },
  receipt58: { width: 164.41, height: null, margin: 10, font: 8, leading: 10.5 },
  receipt80: { width: 226.77, height: null, margin: 12, font: 9, leading: 12 },
};

export interface PdfLine { text: string; bold?: boolean; size?: number; align?: "left" | "center" | "right"; gapBefore?: number; rule?: boolean; }

const esc = (s: string) => s
  .replace(/₹/g, "Rs.").replace(/[–—]/g, "-").replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
  .replace(/[^\x20-\x7E]/g, "?")
  .replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

/** Approximate Helvetica advance width (avg 0.52em) for wrapping/alignment. */
function textWidth(text: string, size: number, bold = false): number {
  return text.length * size * (bold ? 0.56 : 0.52);
}

function wrap(text: string, maxWidth: number, size: number, bold = false): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length) return [""];
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (textWidth(next, size, bold) <= maxWidth || !cur) cur = next;
    else { lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  return lines;
}

/** Render text lines to a multi-page PDF (A4 paginates; receipts are one tall page). */
export function renderPdf(lines: PdfLine[], layout: PdfLayout, title: string): Uint8Array {
  const page = PAGE[layout];
  const usable = page.width - page.margin * 2;
  type Placed = { text: string; x: number; y: number; size: number; bold: boolean; rule?: boolean };
  const pages: Placed[][] = [];
  let cur: Placed[] = [];
  let y = 0; // distance from top margin
  const maxY = page.height === null ? Number.POSITIVE_INFINITY : page.height - page.margin * 2;
  const newPage = () => { pages.push(cur); cur = []; y = 0; };
  for (const line of lines) {
    const size = line.size ?? page.font;
    const leading = Math.max(page.leading, size * 1.35);
    y += line.gapBefore ?? 0;
    if (line.rule) {
      if (y + leading > maxY && cur.length) newPage();
      cur.push({ text: "", x: page.margin, y, size, bold: false, rule: true });
      y += leading * 0.7;
      continue;
    }
    for (const part of wrap(line.text, usable, size, line.bold)) {
      if (y + leading > maxY && cur.length) newPage();
      const w = textWidth(part, size, line.bold);
      const x = line.align === "center" ? (page.width - w) / 2
        : line.align === "right" ? page.width - page.margin - w : page.margin;
      cur.push({ text: part, x: Math.max(page.margin, x), y, size, bold: !!line.bold });
      y += leading;
    }
  }
  pages.push(cur);
  const pageHeight = page.height ?? Math.ceil(y + page.margin * 2);

  const objects: string[] = [];
  const add = (body: string) => { objects.push(body); return objects.length; };
  // Reserve: 1 catalog, 2 pages, 3 font regular, 4 font bold; pages/streams after.
  const pageObjNums: number[] = [];
  const contentObjNums: number[] = [];
  let nextNum = 5;
  for (const placed of pages) {
    pageObjNums.push(nextNum++); contentObjNums.push(nextNum++);
  }
  const infoNum = nextNum;
  objects[0] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objects[1] = `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[2] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`;
  objects[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>`;
  pages.forEach((placed, i) => {
    const stream = placed.map((p) => {
      const yy = pageHeight - page.margin - p.y - p.size;
      if (p.rule) return `0.5 w ${page.margin.toFixed(2)} ${yy.toFixed(2)} m ${(page.width - page.margin).toFixed(2)} ${yy.toFixed(2)} l S`;
      return `BT /${p.bold ? "F2" : "F1"} ${p.size} Tf ${p.x.toFixed(2)} ${yy.toFixed(2)} Td (${esc(p.text)}) Tj ET`;
    }).join("\n");
    objects[pageObjNums[i] - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${page.width.toFixed(2)} ${pageHeight.toFixed(2)}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjNums[i]} 0 R >>`;
    objects[contentObjNums[i] - 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  objects[infoNum - 1] = `<< /Title (${esc(title)}) /Producer (ORBIS) /Creator (ORBIS) >>`;

  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets[i] = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${infoNum} 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

const rs = (paise: number) => `Rs.${(paise / 100).toFixed(2)}`;
const taxLabel = (bps: number) => `${(bps / 100).toString().replace(/\.0+$/, "")}%`;

export function invoicePdf(invoice: PosInvoice, layout: PdfLayout = "a4",
  opts: { customerName?: string | null; refundedPaise?: number } = {}): Uint8Array {
  const s = invoice.snapshot;
  const lines: PdfLine[] = [
    { text: s.businessName || "ORBIS POS", bold: true, size: layout === "a4" ? 16 : 12, align: "center" },
    ...(s.address ? [{ text: s.address, align: "center" as const }] : []),
    ...(s.taxId ? [{ text: `Tax ID: ${s.taxId}`, align: "center" as const }] : []),
    { text: `INVOICE ${invoice.invoiceNumber}`, bold: true, align: "center", gapBefore: 6 },
    { text: `Date: ${invoice.issuedAt.slice(0, 10)}   Status: ${invoice.status}` },
    ...(opts.customerName ? [{ text: `Customer: ${opts.customerName}` }] : []),
    { text: "", rule: true },
  ];
  for (const i of s.items) {
    lines.push({ text: `${i.productName}  x${i.quantity} @ ${rs(i.unitPricePaise)}`, bold: true });
    lines.push({ text: `  Subtotal ${rs(i.lineSubtotalPaise)}  Discount -${rs(i.discountAllocatedPaise)}  Tax ${taxLabel(i.taxBps)} ${rs(i.taxPaise)}  Line total ${rs(i.lineTotalPaise)}` });
  }
  lines.push(
    { text: "", rule: true },
    { text: `Subtotal: ${rs(s.subtotalPaise)}`, align: "right" },
    { text: `Discount: -${rs(s.discountPaise)}`, align: "right" },
    { text: `Tax: ${rs(s.taxPaise)}`, align: "right" },
    { text: `TOTAL: ${rs(s.totalPaise)}`, bold: true, align: "right" },
    { text: `Payment: ${s.paymentMethod} (recorded, not processed)` },
  );
  if (opts.refundedPaise) {
    lines.push({ text: `Refunded so far: ${rs(opts.refundedPaise)}  Remaining: ${rs(s.totalPaise - opts.refundedPaise)}` });
  }
  if (s.receiptFooter) lines.push({ text: s.receiptFooter, align: "center", gapBefore: 8 });
  lines.push({ text: "Generated by ORBIS. GST compliance not claimed.", align: "center", gapBefore: 4 });
  return renderPdf(lines, layout, `Invoice ${invoice.invoiceNumber}`);
}

export function creditNotePdf(cn: CreditNote, layout: PdfLayout = "a4",
  opts: { customerName?: string | null; reversed?: boolean } = {}): Uint8Array {
  const s = cn.snapshot;
  const lines: PdfLine[] = [
    { text: s.businessName || "ORBIS POS", bold: true, size: layout === "a4" ? 16 : 12, align: "center" },
    ...(s.address ? [{ text: s.address, align: "center" as const }] : []),
    ...([s.phone, s.email].filter(Boolean).length
      ? [{ text: [s.phone, s.email].filter(Boolean).join("  "), align: "center" as const }] : []),
    ...(s.taxId ? [{ text: `Tax ID: ${s.taxId}`, align: "center" as const }] : []),
    { text: `CREDIT NOTE ${cn.creditNoteNumber}${opts.reversed ? " (REVERSED)" : ""}`, bold: true, align: "center", gapBefore: 6 },
    { text: `Original invoice: ${s.invoiceNumber ?? "-"}   Refund date: ${s.refundDate}` },
    ...(opts.customerName ? [{ text: `Customer: ${opts.customerName}` }] : []),
    { text: `Reason: ${s.reason}` },
    { text: `Settlement: ${s.settlementMethod} (recorded)  Authorized by: ${s.authorizedBy}` },
    { text: "", rule: true },
  ];
  for (const i of s.items) {
    lines.push({ text: `${i.productName}  x${i.quantity} @ ${rs(i.unitPricePaise)}`, bold: true });
    lines.push({ text: `  Subtotal ${rs(i.subtotalPaise)}  Discount -${rs(i.discountPaise)}  Tax ${taxLabel(i.taxBps)} ${rs(i.taxPaise)}  Line total ${rs(i.totalPaise)}` });
    if (i.restockedQuantity > 0) lines.push({ text: `  Restocked (resellable): ${i.restockedQuantity}` });
  }
  lines.push(
    { text: "", rule: true },
    { text: `Subtotal: ${rs(s.subtotalPaise)}`, align: "right" },
    { text: `Discount: -${rs(s.discountPaise)}`, align: "right" },
    { text: `Tax adjustment: ${rs(s.taxPaise)}`, align: "right" },
    { text: `TOTAL REFUND: ${rs(s.totalPaise)}`, bold: true, align: "right" },
    { text: "Original invoice preserved. GST compliance not claimed.", align: "center", gapBefore: 8 },
  );
  return renderPdf(lines, layout, `Credit Note ${cn.creditNoteNumber}`);
}
