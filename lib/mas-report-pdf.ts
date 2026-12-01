import type { MasLine, MasRow } from "@/lib/mas-report-rows";

/**
 * The MAS Report as a PDF (owner, December 1, 2026: "add download button for mas report, pdf"), laid out like the paper
 * form on screen: the company, the heading, Month / Date / Branch / Officer, then the table of each MAS's New Sales and
 * Collections (Accts, Gross, Inc., Net) with the total. A4 landscape; the table header repeats on each page. Written
 * directly as PDF with the standard fonts, as the payslip is (lib/payslip.ts), so no library is loaded.
 */
export type MasReportPdfInput = {
  company: { name: string; address: string };
  heading: string;
  monthLabel: string; monthCell: string; periodText: string;
  branch: string; officer: string;
  rows: MasRow[]; total: { sales: MasLine; collections: MasLine };
  from: string; to: string; entryCount: number;
};

const PAGE = { width: 842, height: 595, left: 36, right: 806, top: 555, bottom: 50 };
const winAnsi = (value: string) => value.replace(/[—–−]/g, "-").replace(/₱/g, "PHP ").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/…/g, "...").replace(/[^\x20-\x7e\xa0-\xff]/g, "?");
const pdfText = (value: string) => `(${winAnsi(value).replace(/[\\()]/g, (match) => `\\${match}`)})`;
// Helvetica averages about half an em per character; good enough to centre short headings and fit names.
const roughWidth = (value: string, size: number, bold = false) => winAnsi(value).length * size * (bold ? 0.62 : 0.5);
// Names are in capitals, which run wider than the average.
const capsWidth = (value: string, size: number) => winAnsi(value).length * size * 0.64;
const amount = (value: number) => value ? value.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "";
const count = (value: number) => value ? String(value) : "";
const fit = (value: string, size: number, width: number) => {
  let shown = value;
  while (shown.length > 1 && capsWidth(shown, size) > width) shown = shown.slice(0, -1);
  return shown === value ? value : `${shown.slice(0, -3)}...`;
};

export function masReportFileName(input: Pick<MasReportPdfInput, "branch" | "from" | "to">) {
  return `mas-report-${input.branch.replace(/[^A-Za-z0-9]+/g, "-")}-${input.from}-to-${input.to}.pdf`;
}

export function masReportPdf(input: MasReportPdfInput): Uint8Array {
  const pages: string[][] = [[]];
  const ops = () => pages[pages.length - 1];
  let y = PAGE.top;
  const text = (x: number, size: number, value: string, font = "F1", gray = 0) => ops().push(`${gray} g BT /${font} ${size} Tf ${x.toFixed(1)} ${y.toFixed(1)} Td ${pdfText(value)} Tj ET`);
  const centre = (size: number, value: string, font = "F1", gray = 0, from = PAGE.left, to = PAGE.right) =>
    text(from + (to - from - roughWidth(value, size, font === "F2")) / 2, size, value, font, gray);
  // Courier is 0.6 em wide, so numbers are right-aligned exactly.
  const right = (xRight: number, size: number, value: string, font = "F3", gray = 0) => ops().push(`${gray} g BT /${font} ${size} Tf ${(xRight - winAnsi(value).length * size * 0.6).toFixed(1)} ${y.toFixed(1)} Td ${pdfText(value)} Tj ET`);

  // Columns: No., MAS, then Accts, Gross, Inc., Net for New Sales and for Collections.
  const widths = [30, 196, 50, 81, 70, 81, 50, 81, 70, 61];
  const scale = (PAGE.right - PAGE.left) / widths.reduce((sum, width) => sum + width, 0);
  const xs = widths.reduce<number[]>((edges, width) => [...edges, edges[edges.length - 1] + width * scale], [PAGE.left]);
  const ROW = 17;
  const box = (x1: number, top: number, x2: number, height: number, fill = "") =>
    ops().push(`${fill ? `${fill} rg ${x1.toFixed(1)} ${(top - height).toFixed(1)} ${(x2 - x1).toFixed(1)} ${height} re f ` : ""}0.25 G 0.6 w ${x1.toFixed(1)} ${(top - height).toFixed(1)} ${(x2 - x1).toFixed(1)} ${height} re S`);

  const tableHeader = () => {
    const top = y;
    box(xs[0], top, xs[1], ROW * 2); box(xs[1], top, xs[2], ROW * 2);
    box(xs[2], top, xs[6], ROW, "0.88 0.94 0.99"); box(xs[6], top, xs[10], ROW, "0.99 0.95 0.86");
    y = top - 12;
    centre(9, "NEW SALES DATA", "F2", 0, xs[2], xs[6]); centre(9, "COLLECTION DATA", "F2", 0, xs[6], xs[10]);
    for (let index = 0; index < 8; index++) box(xs[index + 2], top - ROW, xs[index + 3], ROW);
    y = top - ROW - 12;
    ["Accts", "Gross", "Inc.", "Net", "Accts", "Gross", "Inc.", "Net"].forEach((label, index) => centre(8.5, label, "F2", 0, xs[index + 2], xs[index + 3]));
    y = top - ROW - 6;
    centre(8.5, "NO.", "F2", 0, xs[0], xs[1]);
    y = top - ROW + 2; centre(8.5, "MARKETING", "F2", 0, xs[1], xs[2]);
    y = top - ROW - 9; centre(8.5, "ACCNT. STAFF", "F2", 0, xs[1], xs[2]);
    y = top - ROW * 2;
  };
  const line = (cells: string[], bold = false, red = false) => {
    const top = y;
    cells.forEach((_, index) => box(xs[index], top, xs[index + 1], ROW));
    y = top - 12;
    const gray = 0;
    const color = red ? "0.6 0.1 0.1 rg " : "";
    const before = ops().length;
    if (cells[0]) centre(8.5, cells[0], bold ? "F2" : "F1", gray, xs[0], xs[1]);
    text(xs[1] + 4, 8.5, fit(cells[1], 8.5, xs[2] - xs[1] - 8), bold ? "F2" : "F1", gray);
    cells.slice(2).forEach((value, index) => { if (value) right(xs[index + 3] - 4, 8.5, value, bold ? "F4" : "F3", gray); });
    if (color) for (let index = before; index < ops().length; index++) ops()[index] = ops()[index].replace(/^0 g /, color);
    y = top - ROW;
  };
  const cellsOf = (value: MasLine) => [count(value.accounts), amount(value.gross), amount(value.incentives), amount(value.net)];

  // Heading, as the paper form.
  centre(15, input.company.name, "F2");
  y -= 14; if (input.company.address) centre(9, input.company.address, "F1", 0.3);
  y -= 14; centre(10, input.heading.toUpperCase(), "F2", 0.35);
  y -= 24;
  const field = (x: number, label: string, value: string) => { text(x, 9.5, label, "F2"); text(x + roughWidth(label, 9.5, true) + 8, 9.5, value || "-"); };
  field(PAGE.left, input.monthLabel, input.monthCell); field(PAGE.left + 400, "DATE:", input.periodText);
  y -= 15;
  field(PAGE.left, "BRANCH:", input.branch.toUpperCase()); field(PAGE.left + 400, "OFFICER'S NAME:", input.officer);
  y -= 14;
  tableHeader();

  input.rows.forEach((row, index) => {
    if (y - ROW < PAGE.bottom + ROW) {
      pages.push([]); y = PAGE.top;
      text(PAGE.left, 9, `${input.branch} - MAS Report ${input.periodText} (continued)`, "F1", 0.4); y -= 14;
      tableHeader();
    }
    line([String(index + 1), `${row.name.toUpperCase()}${row.assigned ? "" : " (not assigned here)"}`, ...cellsOf(row.sales), ...cellsOf(row.collections)]);
  });
  if (!input.rows.length) { text(PAGE.left + 4, 9, "No MAS is assigned to this branch and nothing was encoded for it in this period.", "F1", 0.4); y -= ROW; }
  const totals = (value: MasLine) => [String(value.accounts), amount(value.gross) || "0", amount(value.incentives) || "0", amount(value.net) || "0"];
  line(["", "TOTAL", ...totals(input.total.sales), ...totals(input.total.collections)], true, true);
  y -= 14;
  if (y > PAGE.bottom) text(PAGE.left, 7.5, `New Sales and Collections encoded for ${input.branch} (${input.entryCount} entries). Net = Gross less Inc. (the MAS's incentive). Collections count for the person accountable for the cash.`, "F1", 0.4);

  pages.forEach((page, index) => page.push(
    `0.5 g BT /F1 7.5 Tf ${PAGE.left} 28 Td ${pdfText(`MAS Report - ${input.branch} - ${input.from} to ${input.to}`)} Tj ET`,
    `0.5 g BT /F1 7.5 Tf ${PAGE.right - 50} 28 Td ${pdfText(`Page ${index + 1} of ${pages.length}`)} Tj ET`,
  ));

  // Objects: 1 catalog, 2 page tree, 3-6 fonts, then a page and its content stream per page.
  const fonts = ["Helvetica", "Helvetica-Bold", "Courier", "Courier-Bold"];
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${7 + index * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    ...fonts.map((font) => `<< /Type /Font /Subtype /Type1 /BaseFont /${font} /Encoding /WinAnsiEncoding >>`),
  ];
  for (const [index, page] of pages.entries()) {
    const stream = page.join("\n");
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R >> >> /Contents ${8 + index * 2} 0 R >>`);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let pdf = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets = objects.map((body, index) => { const offset = pdf.length; pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; return offset; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  // Every character is a single Latin-1 byte (winAnsi), so string lengths above are byte offsets.
  return Uint8Array.from(pdf, (character) => character.charCodeAt(0));
}
