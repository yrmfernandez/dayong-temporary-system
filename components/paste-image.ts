"use client";

/**
 * A copied photo can be uploaded (owner, December 1, 2026): a screenshot or a photo copied from Messenger, GCash, the
 * gallery or the web. Two ways, both giving File objects for the normal upload path (compressed as any photo):
 *
 * - Paste photo button: reads the clipboard (navigator.clipboard.read). Works on Chrome, Edge and Safari on a PC and a
 *   phone; the browser may ask to allow it. Where it is not supported, the message says to press Ctrl+V instead.
 * - Ctrl+V (or long-press Paste) on the upload box: the paste event's images.
 */

const nameFor = (type: string, index: number) => `Pasted photo ${index + 1}.${type.split("/")[1]?.replace("jpeg", "jpg") || "png"}`;

/** The images in a paste event (none when only text was copied). */
export function pastedImages(event: { clipboardData: DataTransfer | null }): File[] {
  const items = Array.from(event.clipboardData?.items ?? []);
  return items.filter((item) => item.kind === "file" && item.type.startsWith("image/"))
    .map((item, index) => {
      const file = item.getAsFile();
      return file ? new File([file], file.name && file.name !== "image.png" ? file.name : nameFor(file.type, index), { type: file.type }) : null;
    })
    .filter((file): file is File => Boolean(file));
}

export const PASTE_UNSUPPORTED = "This browser cannot read the copied photo with the button. Click the photo box and press Ctrl+V (on a phone, press and hold the box, then Paste).";

/** Reads the copied images with the clipboard API; throws a clear message when there is none or it is not allowed. */
export async function readClipboardImages(): Promise<File[]> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.read) throw new Error(PASTE_UNSUPPORTED);
  let items: ClipboardItems;
  try { items = await navigator.clipboard.read(); }
  catch { throw new Error("The copied photo could not be read: allow the browser to see the clipboard, or click the photo box and press Ctrl+V."); }
  const files: File[] = [];
  for (const item of items) {
    const type = item.types.find((name) => name.startsWith("image/"));
    if (!type) continue;
    const blob = await item.getType(type);
    files.push(new File([blob], nameFor(type, files.length), { type }));
  }
  if (!files.length) throw new Error("No photo is copied. Copy the photo first (right-click or press and hold it, then Copy image), then press Paste photo.");
  return files;
}
