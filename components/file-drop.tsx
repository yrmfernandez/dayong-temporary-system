"use client";

import { useRef, useState } from "react";
import { ClipboardPaste, FileText, ImageIcon, Paperclip, Upload } from "lucide-react";

import { pastedImages, PASTE_UNSUPPORTED, readClipboardImages } from "@/components/paste-image";
import { Button } from "@/components/ui/button";

/**
 * Attaching files on a record (Deceased Members, Incident Reports): a box to drop files on, Choose files, or paste a
 * copied photo (December 1, 2026; components/paste-image.ts), and the helpers to send them.
 */
export function FileDrop({ onFiles, disabled, accept }: { onFiles: (files: FileList | File[] | null) => void; disabled: boolean; accept: string }) {
  const [over, setOver] = useState(false);
  const [pasteError, setPasteError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  return <div tabIndex={0} aria-label="Files: drop, choose, or press Ctrl+V to paste a copied photo" onDragOver={(event) => { event.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
    onDrop={(event) => { event.preventDefault(); setOver(false); if (!disabled) onFiles(event.dataTransfer.files); }}
    onPaste={(event) => { const files = pastedImages(event); if (!files.length || disabled) return; event.preventDefault(); setPasteError(""); onFiles(files); }}
    className={`flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed px-4 py-6 text-center text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 ${over ? "border-primary bg-primary/5" : "border-input"}`}>
    <Upload className="size-5 text-muted-foreground" />
    <p className="text-muted-foreground">Drop files here, paste a copied photo, or</p>
    <div className="flex flex-wrap justify-center gap-2">
      <Button type="button" variant="outline" size="sm" onClick={() => input.current?.click()} disabled={disabled}><Paperclip className="mr-2 size-4" />Choose files</Button>
      <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={async () => {
        setPasteError("");
        try { onFiles(await readClipboardImages()); } catch (caught) { setPasteError(caught instanceof Error ? caught.message : PASTE_UNSUPPORTED); }
      }}><ClipboardPaste className="mr-2 size-4" />Paste photo</Button>
    </div>
    {pasteError && <p role="alert" className="text-xs text-red-700">{pasteError}</p>}
    <input ref={input} type="file" multiple accept={accept} className="hidden" onChange={(event) => { onFiles(event.target.files); event.target.value = ""; }} />
  </div>;
}

export const FileIcon = ({ type }: { type: string }) => type.startsWith("image/") ? <ImageIcon className="size-4 shrink-0 text-muted-foreground" /> : <FileText className="size-4 shrink-0 text-muted-foreground" />;

export const sizeLabel = (bytes: number) => bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1000))} KB`;

/**
 * A photo over 1.5 MB is redrawn at most 2,000 px wide or tall as a JPEG, in colour, so documents stay readable and
 * the upload stays under the 4 MB limit. Other files (PDF, Word, Excel, HEIC the browser cannot draw) go as they are.
 */
export async function shrinkIfPhoto(file: File): Promise<File> {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size <= 1_500_000) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    return blob && blob.size < file.size ? new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" }) : file;
  } catch { return file; }
}

/**
 * The files the server accepts (photos, PDF, Word, Excel; at most `maxBytes`, except photos, which are shrunk), and a
 * message naming the rest.
 */
export function acceptedFiles(list: FileList | File[] | null, types: Record<string, string>, maxBytes: number) {
  const picked = [...(list ?? [])];
  const refused = picked.filter((file) => !types[file.type] && !/\.(pdf|docx?|xlsx?|jpe?g|png|webp|heic|heif)$/i.test(file.name));
  const tooBig = picked.filter((file) => file.size > maxBytes && !/^image\/(jpeg|png|webp)$/.test(file.type));
  const ok = picked.filter((file) => !refused.includes(file) && !tooBig.includes(file));
  const problems = [...refused.map((file) => `${file.name}: use a photo, PDF, Word or Excel file.`), ...tooBig.map((file) => `${file.name} is over ${Math.round(maxBytes / 1_000_000)} MB.`)];
  return { ok, problem: problems.join("\n") };
}
