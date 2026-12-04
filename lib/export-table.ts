/**
 * One export for every page (owner, December 4, 2026: "all page that have download update it to pdf, csv and print ...
 * add something function to call it in the code so that whenever i instruct to add download in a certain page you can
 * just call it"). A page describes what it shows once, as an ExportTable, and gets the same thing three ways:
 *
 *   - exportPdf(table): an A4 PDF (landscape when the widest section has many columns), written directly with the
 *     standard fonts like the payslip and MAS Report (no library); the company heading, the title, the details, each
 *     section's table with its header repeated on every page, totals in bold, signature lines, page numbers.
 *   - exportCsv(table): one CSV (UTF-8 with BOM so Excel reads ₱ and ñ), sections one after another.
 *   - exportHtml(table): the same as a printable page; components/export-buttons.tsx prints it in a hidden frame.
 *
 * Use components/export-buttons.tsx <ExportButtons build={() => table} /> on the page. Safe in the browser.
 */
export const EXPORT_COMPANY = { name: "D' SAN ROQUE DAYONG PROVIDERS, INC.", address: "Prk. 4 Eco City Heights, Nalum, Baliok Davao City" };

/** money: 2 decimals with commas (PDF and print), plain number in the CSV; number: as given; text (default). */
export type ExportColumn = { label: string; format?: "text" | "money" | "number"; align?: "left" | "right" | "center"; /** Relative width (default 1, money 1.1). */ width?: number };
export type ExportCell = string | number | null | undefined;
export type ExportSection = { heading?: string; columns: ExportColumn[]; rows: ExportCell[][]; totals?: ExportCell[]; note?: string; empty?: string };
export type ExportTable = {
  title: string;
  /** File name without the extension, e.g. vendor-payables-2026-12-04. */
  fileName: string;
  subtitle?: string;
  /** Label and value pairs under the title: Period, Branch, Status... */
  meta?: Array<[string, string]>;
  sections: ExportSection[];
  /** Small print under the tables. */
  footer?: string;
  /** Signature lines at the end: Prepared by, Approved by... */
  signatures?: string[];
  landscape?: boolean;
  company?: { name: string; address?: string };
};

const isMoney = (column?: ExportColumn) => column?.format === "money";
const alignOf = (column?: ExportColumn) => column?.align ?? (column?.format === "money" || column?.format === "number" ? "right" : "left");
const moneyText = (value: number) => value.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** A cell as shown in the PDF and on print. */
export function cellText(cell: ExportCell, column?: ExportColumn) {
  if (cell === null || cell === undefined || cell === "") return "";
  if (typeof cell === "number") return isMoney(column) ? moneyText(cell) : String(cell);
  return String(cell);
}
/** A cell as written in the CSV: numbers stay plain so a spreadsheet can add them up. */
// Text starting with = + @ or - would run as a formula in a spreadsheet: a leading ' keeps it text (as MAM did).
const csvValue = (cell: ExportCell) => cell === null || cell === undefined ? "" : typeof cell === "number" ? String(Math.round(cell * 100) / 100) : String(cell).replace(/^[=+@-]/, "'$&");
const csvCell = (value: string) => /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

export function exportCsv(table: ExportTable) {
  const lines: string[][] = [[table.title], ...(table.subtitle ? [[table.subtitle]] : []), ...(table.meta ?? []).map(([label, value]) => [label, value])];
  for (const section of table.sections) {
    lines.push([]);
    if (section.heading) lines.push([section.heading]);
    lines.push(section.columns.map((column) => column.label));
    for (const row of section.rows) lines.push(section.columns.map((_, index) => csvValue(row[index])));
    if (section.totals) lines.push(section.columns.map((_, index) => csvValue(section.totals![index])));
  }
  if (table.footer) lines.push([], [table.footer]);
  return `﻿${lines.map((line) => line.map(csvCell).join(",")).join("\r\n")}`;
}

const html = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A printable page of the table, in black on white, A4. */
export function exportHtml(table: ExportTable) {
  const company = table.company ?? EXPORT_COMPANY;
  const landscape = table.landscape ?? isWide(table);
  const sections = table.sections.map((section) => `
    ${section.heading ? `<h2>${html(section.heading)}</h2>` : ""}
    <table><thead><tr>${section.columns.map((column) => `<th class="${alignOf(column)}">${html(column.label)}</th>`).join("")}</tr></thead>
    <tbody>${section.rows.length ? section.rows.map((row) => `<tr>${section.columns.map((column, index) => `<td class="${alignOf(column)}">${html(cellText(row[index], column))}</td>`).join("")}</tr>`).join("")
      : `<tr><td colspan="${section.columns.length}" class="empty">${html(section.empty ?? "Nothing to show.")}</td></tr>`}</tbody>
    ${section.totals ? `<tfoot><tr>${section.columns.map((column, index) => `<td class="${alignOf(column)}">${html(cellText(section.totals![index], column))}</td>`).join("")}</tr></tfoot>` : ""}
    </table>${section.note ? `<p class="note">${html(section.note)}</p>` : ""}`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${html(table.title)}</title><style>
    @page { size: A4 ${landscape ? "landscape" : "portrait"}; margin: 12mm; }
    * { box-sizing: border-box; } body { font: 10px/1.35 Arial, Helvetica, sans-serif; color: #000; background: #fff; margin: 0; }
    .company { text-align: center; font-weight: 700; font-size: 15px; } .address { text-align: center; color: #444; }
    h1 { text-align: center; font-size: 12px; letter-spacing: .04em; text-transform: uppercase; color: #333; margin: 6px 0 10px; }
    .subtitle { text-align: center; color: #444; margin-top: -6px; margin-bottom: 8px; }
    .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 2px 24px; margin-bottom: 10px; } .meta b { margin-right: 6px; }
    h2 { font-size: 11px; margin: 12px 0 4px; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 6px; } thead { display: table-header-group; } tr { page-break-inside: avoid; }
    th, td { border: 1px solid #999; padding: 3px 5px; vertical-align: top; } th { background: #eee; font-weight: 700; }
    tfoot td { font-weight: 700; background: #f5f5f5; } .right { text-align: right; white-space: nowrap; } .center { text-align: center; }
    .empty { text-align: center; color: #666; padding: 10px; } .note, .footer { color: #444; font-size: 9px; }
    .signatures { display: flex; gap: 32px; margin-top: 36px; } .signatures div { flex: 1; border-top: 1px solid #000; padding-top: 3px; text-align: center; }
  </style></head><body>
    <div class="company">${html(company.name)}</div>${company.address ? `<div class="address">${html(company.address)}</div>` : ""}
    <h1>${html(table.title)}</h1>${table.subtitle ? `<div class="subtitle">${html(table.subtitle)}</div>` : ""}
    ${table.meta?.length ? `<div class="meta">${table.meta.map(([label, value]) => `<div><b>${html(label)}:</b>${html(value || "-")}</div>`).join("")}</div>` : ""}
    ${sections}
    ${table.footer ? `<p class="footer">${html(table.footer)}</p>` : ""}
    ${table.signatures?.length ? `<div class="signatures">${table.signatures.map((label) => `<div>${html(label)}</div>`).join("")}</div>` : ""}
  </body></html>`;
}

const isWide = (table: ExportTable) => Math.max(0, ...table.sections.map((section) => section.columns.length)) > 6;

// ---------------------------------------------------------------- PDF

const winAnsi = (value: string) => value.replace(/[—–−]/g, "-").replace(/₱/g, "PHP ").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/…/g, "...").replace(/[^\x20-\x7e\xa0-\xff]/g, "?");
const pdfText = (value: string) => `(${winAnsi(value).replace(/[\\()]/g, (match) => `\\${match}`)})`;
// Helvetica averages about half an em; bold and capitals run wider. Good enough to centre and to fit text in a cell.
const roughWidth = (value: string, size: number, bold = false) => winAnsi(value).length * size * (bold ? 0.6 : 0.52);
const fit = (value: string, size: number, width: number, bold = false) => {
  if (roughWidth(value, size, bold) <= width) return value;
  let shown = value;
  while (shown.length > 1 && roughWidth(`${shown}...`, size, bold) > width) shown = shown.slice(0, -1);
  return `${shown}...`;
};

export function exportPdf(table: ExportTable): Uint8Array {
  const landscape = table.landscape ?? isWide(table);
  const PAGE = landscape ? { width: 842, height: 595, left: 30, right: 812, top: 560, bottom: 46 } : { width: 595, height: 842, left: 36, right: 559, top: 806, bottom: 50 };
  const company = table.company ?? EXPORT_COMPANY;
  const pages: string[][] = [[]];
  const ops = () => pages[pages.length - 1];
  let y = PAGE.top;
  const text = (x: number, size: number, value: string, font = "F1", gray = 0) => ops().push(`${gray} g BT /${font} ${size} Tf ${x.toFixed(1)} ${y.toFixed(1)} Td ${pdfText(value)} Tj ET`);
  const centre = (size: number, value: string, font = "F1", gray = 0) => text(PAGE.left + (PAGE.right - PAGE.left - roughWidth(value, size, font === "F2")) / 2, size, value, font, gray);
  const ROW = 15, SIZE = 8;
  const newPage = () => { pages.push([]); y = PAGE.top; text(PAGE.left, 8, `${table.title} (continued)`, "F1", 0.45); y -= 16; };

  centre(14, company.name, "F2");
  if (company.address) { y -= 13; centre(8.5, company.address, "F1", 0.3); }
  y -= 18; centre(11, table.title.toUpperCase(), "F2", 0.25);
  if (table.subtitle) { y -= 13; centre(8.5, table.subtitle, "F1", 0.3); }
  y -= 18;
  const meta = table.meta ?? [];
  const half = (PAGE.right - PAGE.left) / 2;
  for (let index = 0; index < meta.length; index += 2) {
    for (const [offset, pair] of [[0, meta[index]], [half, meta[index + 1]]] as const) {
      if (!pair) continue;
      text(PAGE.left + offset, 8.5, `${pair[0]}:`, "F2");
      text(PAGE.left + offset + roughWidth(`${pair[0]}:`, 8.5, true) + 6, 8.5, fit(pair[1] || "-", 8.5, half - roughWidth(`${pair[0]}:`, 8.5, true) - 16));
    }
    y -= 13;
  }

  for (const section of table.sections) {
    const weights = section.columns.map((column) => column.width ?? (isMoney(column) ? 1.1 : 1));
    const scale = (PAGE.right - PAGE.left) / weights.reduce((sum, value) => sum + value, 0);
    const xs = weights.reduce<number[]>((edges, value) => [...edges, edges[edges.length - 1] + value * scale], [PAGE.left]);
    const box = (index: number, top: number, fill = "") => ops().push(`${fill ? `${fill} rg ${xs[index].toFixed(1)} ${(top - ROW).toFixed(1)} ${(xs[index + 1] - xs[index]).toFixed(1)} ${ROW} re f ` : ""}0.55 G 0.5 w ${xs[index].toFixed(1)} ${(top - ROW).toFixed(1)} ${(xs[index + 1] - xs[index]).toFixed(1)} ${ROW} re S`);
    const row = (cells: ExportCell[], bold = false, fill = "") => {
      if (y - ROW < PAGE.bottom) { newPage(); header(); }
      const top = y;
      section.columns.forEach((column, index) => {
        box(index, top, fill);
        const value = cellText(cells[index], column), width = xs[index + 1] - xs[index] - 6, font = bold ? "F2" : "F1";
        const shown = fit(value, SIZE, width, bold);
        const x = alignOf(column) === "right" ? xs[index + 1] - 3 - roughWidth(shown, SIZE, bold) : alignOf(column) === "center" ? xs[index] + (xs[index + 1] - xs[index] - roughWidth(shown, SIZE, bold)) / 2 : xs[index] + 3;
        y = top - 10.5; if (shown) text(x, SIZE, shown, font); y = top;
      });
      y = top - ROW;
    };
    const header = () => row(section.columns.map((column) => column.label), true, "0.92 0.92 0.92");
    y -= 6;
    if (section.heading) { if (y - ROW * 3 < PAGE.bottom) newPage(); text(PAGE.left, 9.5, section.heading, "F2"); y -= 8; }
    if (y - ROW * 2 < PAGE.bottom) newPage();
    header();
    if (!section.rows.length) { y -= 11; text(PAGE.left + 4, SIZE, section.empty ?? "Nothing to show.", "F1", 0.45); y -= 6; }
    for (const cells of section.rows) row(cells);
    if (section.totals) row(section.totals, true, "0.96 0.96 0.96");
    if (section.note) { y -= 11; if (y < PAGE.bottom) newPage(); text(PAGE.left, 7.5, fit(section.note, 7.5, PAGE.right - PAGE.left), "F1", 0.4); }
  }
  if (table.footer) { y -= 16; if (y < PAGE.bottom) newPage(); text(PAGE.left, 7.5, fit(table.footer, 7.5, PAGE.right - PAGE.left), "F1", 0.4); }
  if (table.signatures?.length) {
    y -= 46; if (y < PAGE.bottom) { newPage(); y -= 30; }
    const width = (PAGE.right - PAGE.left) / table.signatures.length;
    table.signatures.forEach((label, index) => {
      const x1 = PAGE.left + index * width + 10, x2 = PAGE.left + (index + 1) * width - 10;
      ops().push(`0 G 0.6 w ${x1.toFixed(1)} ${y.toFixed(1)} m ${x2.toFixed(1)} ${y.toFixed(1)} l S`);
      const keep = y; y -= 10; text(x1 + (x2 - x1 - roughWidth(label, 8)) / 2, 8, label); y = keep;
    });
  }
  const printed = new Date().toLocaleString("en-US", { timeZone: "Asia/Manila", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
  pages.forEach((page, index) => page.push(
    `0.5 g BT /F1 7 Tf ${PAGE.left} 26 Td ${pdfText(`${table.title} - printed ${printed}`)} Tj ET`,
    `0.5 g BT /F1 7 Tf ${PAGE.right - 52} 26 Td ${pdfText(`Page ${index + 1} of ${pages.length}`)} Tj ET`,
  ));

  // Objects: 1 catalog, 2 page tree, 3-4 fonts, then a page and its content stream per page.
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${5 + index * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    ...["Helvetica", "Helvetica-Bold"].map((font) => `<< /Type /Font /Subtype /Type1 /BaseFont /${font} /Encoding /WinAnsiEncoding >>`),
  ];
  for (const [index, page] of pages.entries()) {
    const stream = page.join("\n");
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + index * 2} 0 R >>`);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let pdf = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets = objects.map((body, index) => { const offset = pdf.length; pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; return offset; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  // Every character is one Latin-1 byte (winAnsi), so the string lengths above are byte offsets.
  return Uint8Array.from(pdf, (character) => character.charCodeAt(0));
}

/**
 * Columns from plain labels, for pages that already have a header row: the labels named in `money` are money, those in
 * `numbers` plain numbers, `wide` gets twice the width.
 */
export function columnsOf(labels: string[], options: { money?: string[]; numbers?: string[]; wide?: string[] } = {}): ExportColumn[] {
  return labels.map((label) => ({
    label, format: options.money?.includes(label) ? "money" : options.numbers?.includes(label) ? "number" : "text",
    width: options.wide?.includes(label) ? 2 : undefined,
  }));
}
