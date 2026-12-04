"use client";

import { FileDown, FileSpreadsheet, Printer } from "lucide-react";

import { Button } from "@/components/ui/button";
import { exportCsv, exportHtml, exportPdf, type ExportTable } from "@/lib/export-table";

/**
 * PDF, CSV and Print for any page (owner, December 4, 2026; lib/export-table.ts). The page passes `build`, which returns
 * what it shows as an ExportTable; it is built only when a button is pressed, so it always matches the filters on screen.
 *
 *   <ExportButtons build={() => ({ title: "Vendor Payables", fileName: `vendor-payables-${today}`, sections: [...] })} />
 */
export type ExportFormat = "pdf" | "csv" | "print";

export function downloadBlob(fileName: string, blob: Blob) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob); link.download = fileName; link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

/** Prints a page of HTML in a hidden frame, so the app around it is not printed. */
export function printHtml(page: string) {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  document.body.appendChild(frame);
  const doc = frame.contentWindow?.document;
  if (!doc) { frame.remove(); return; }
  doc.open(); doc.write(page); doc.close();
  setTimeout(() => {
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
    setTimeout(() => frame.remove(), 60_000);
  }, 250);
}

export function runExport(format: ExportFormat, table: ExportTable) {
  if (format === "pdf") downloadBlob(`${table.fileName}.pdf`, new Blob([exportPdf(table) as BlobPart], { type: "application/pdf" }));
  else if (format === "csv") downloadBlob(`${table.fileName}.csv`, new Blob([exportCsv(table)], { type: "text/csv;charset=utf-8" }));
  else printHtml(exportHtml(table));
}

export function ExportButtons({ build, disabled = false, formats = ["pdf", "csv", "print"], size = "sm", className = "" }: {
  build: () => ExportTable; disabled?: boolean; formats?: ExportFormat[]; size?: "sm" | "default"; className?: string;
}) {
  const labels: Record<ExportFormat, [string, typeof Printer]> = { pdf: ["PDF", FileDown], csv: ["CSV", FileSpreadsheet], print: ["Print", Printer] };
  return <div className={`flex flex-wrap gap-2 print:hidden ${className}`}>
    {formats.map((format) => {
      const [label, Icon] = labels[format];
      return <Button key={format} type="button" size={size} variant="outline" disabled={disabled} onClick={() => runExport(format, build())}><Icon className="mr-1.5 size-4" />{label}</Button>;
    })}
  </div>;
}
