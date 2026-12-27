import { msg } from "gt-react";

import { m } from "~/i18n/messages";

export type AttachPreviewFile = (readFile: () => Promise<File>) => Promise<void>;

/** Resolves web references without inheriting the desktop renderer's custom app scheme. */
export function resolveProtocolRelativeMediaUrl(src: string): string {
  if (!src.startsWith("//")) return src;
  const protocol =
    typeof window !== "undefined" && window.location.protocol === "http:" ? "http:" : "https:";
  return `${protocol}${src}`;
}

// Data URL escapes are raw bytes, not UTF-8, so `%89` must stay one byte.
function decodePercentBytes(payload: string) {
  const encoder = new TextEncoder();
  return Uint8Array.from(
    payload
      .split(/(%[0-9a-f]{2})/i)
      .flatMap((part) =>
        /^%[0-9a-f]{2}$/i.test(part)
          ? [Number.parseInt(part.slice(1), 16)]
          : [...encoder.encode(part)],
      ),
  );
}

/** Decodes inline media locally; desktop connect-src omits `data:`, so fetch() cannot read it. */
function readDataUrlBlob(src: string): Blob {
  // A fragment is never part of the payload; a literal `#` in data must be escaped as `%23`.
  const url = src.split("#", 1)[0] ?? src;
  const comma = url.indexOf(",");
  const header = url.slice("data:".length, comma);
  const mimeType = (header.split(";", 1)[0] ?? "").trim();
  const payload = url.slice(comma + 1);
  try {
    if (comma < 0) throw new Error(m(msg("Missing data URL payload.")));
    const isBase64 = /;\s*base64\s*$/i.test(header);
    // Base64 text is ASCII, so any escape that is not valid UTF-8 is malformed anyway.
    const bytes = isBase64
      ? Uint8Array.from(atob(decodeURIComponent(payload)), (char) => char.charCodeAt(0))
      : decodePercentBytes(payload);
    return new Blob([bytes], { type: mimeType || "text/plain" });
  } catch (cause) {
    throw new Error(m(msg("This inline media could not be decoded.")), { cause });
  }
}

async function fetchMediaBlob(src: string): Promise<Blob> {
  const response = await fetch(src).catch(() => null);
  if (response?.ok) return response.blob();
  // An <img> can show media that fetch() may not read (CORS, CSP, cookies); desktop reads it natively.
  const desktop = typeof window === "undefined" ? undefined : window.desktopBridge;
  const native =
    desktop && /^https?:/i.test(src) ? await desktop.readMedia(src).catch(() => null) : null;
  if (native && native.status >= 200 && native.status < 300) {
    return new Blob([new Uint8Array(native.data)], { type: native.mimeType });
  }
  const status = native?.status ?? response?.status;
  if (status !== undefined)
    throw new Error(m(msg`The file could not be fetched (HTTP ${{ status }}).`));
  throw new Error(
    desktop
      ? m(msg("The file could not be fetched. Check the connection and try again."))
      : m(
          msg(
            "The file could not be fetched. The host may block browser access (CORS), or the connection may be unavailable.",
          ),
        ),
  );
}

export async function readMediaBlob(src: string): Promise<Blob> {
  if (/^data:/i.test(src)) return readDataUrlBlob(src);
  const blob = await fetchMediaBlob(src);
  if (blob.type.split(";", 1)[0] === "text/html") {
    throw new Error(
      m(msg("This link returned a web page instead of media. Open the original URL.")),
    );
  }
  return blob;
}

export async function downloadMedia(src: string, name: string): Promise<void> {
  const url = URL.createObjectURL(await readMediaBlob(src));
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

function resolveNavigableMediaUrl(src: string): string {
  const resolved = resolveProtocolRelativeMediaUrl(src);
  if (/^(?:https?|blob|data):/i.test(resolved)) return resolved;
  if (typeof window !== "undefined" && window.location?.href) {
    try {
      return new URL(resolved, window.location.href).href;
    } catch {
      return resolved;
    }
  }
  return resolved;
}

/**
 * Opens media in a new browser tab (or external browser on desktop).
 * Opens the blank tab synchronously before resolving async signed URLs so browser popup blockers
 * keep the user click activation, and closes the tab if resolving fails.
 */
export async function openMediaInNewTab(resolveUrl: () => Promise<string>): Promise<void> {
  const desktop = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (desktop) {
    const url = resolveNavigableMediaUrl(await resolveUrl());
    if (/^https?:/i.test(url)) {
      const opened = await desktop.openExternal(url);
      if (!opened) throw new Error(m(msg("Unable to open media in a new tab.")));
      return;
    }
  }

  if (typeof window === "undefined" || typeof window.open !== "function") {
    throw new Error(m(msg("Opening a new tab is unavailable here.")));
  }

  const tab = window.open("", "_blank");
  if (!tab) {
    throw new Error(
      m(msg("Pop-up blocked. Allow pop-ups for this site to open media in a new tab.")),
    );
  }

  try {
    const rawUrl = resolveNavigableMediaUrl(await resolveUrl());
    let targetUrl = rawUrl;
    let revokeUrl: string | null = null;
    // Browsers block top-level navigation to data: URLs; convert inline media to a blob URL first.
    if (/^data:/i.test(rawUrl)) {
      targetUrl = URL.createObjectURL(await readMediaBlob(rawUrl));
      revokeUrl = targetUrl;
    }
    tab.opener = null;
    if (/^https?:/i.test(targetUrl) && tab.document?.body) {
      const link = tab.document.createElement("a");
      link.href = targetUrl;
      link.rel = "noreferrer";
      tab.document.body.append(link);
      link.click();
    } else {
      tab.location.replace(targetUrl);
    }
    if (revokeUrl) {
      setTimeout(() => URL.revokeObjectURL(revokeUrl), 60_000);
    }
  } catch (error) {
    tab.close();
    throw error;
  }
}

export async function readMediaPng(src: string): Promise<Blob> {
  const blob = await readMediaBlob(src);
  if (blob.type.split(";", 1)[0] === "image/png") return blob;

  const url = URL.createObjectURL(blob);
  const image = new Image();
  image.src = url;
  try {
    try {
      await image.decode();
    } catch (cause) {
      throw new Error(
        m(msg("The browser could not decode this image for copying. Try saving it instead.")),
        {
          cause,
        },
      );
    }
    const { naturalWidth: width, naturalHeight: height } = image;
    if (width <= 0 || height <= 0 || width * height > 64_000_000) {
      throw new Error(
        m(msg("This image is too large or has no usable dimensions. Try saving it instead.")),
      );
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error(m(msg("Image copying is unavailable in this browser.")));
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (png) =>
          png
            ? resolve(png)
            : reject(new Error(m(msg("The image could not be converted to PNG.")))),
        "image/png",
      );
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}
