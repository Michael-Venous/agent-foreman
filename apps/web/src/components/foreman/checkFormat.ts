export interface ParsedDeviationItem {
  readonly label: string | null;
  readonly detail: string;
}

export interface ParsedDeviationMessage {
  readonly intro: string;
  readonly items: readonly ParsedDeviationItem[];
  readonly footer: string | null;
}

const DEVIATION_PREFIX = /^Made differently from what you agreed:\s*/i;
export const isResultWithChanges = (text: string) => DEVIATION_PREFIX.test(text.trim());

const DEVIATION_FOOTER = /\s+(Is that what you want\?)\s*$/i;
const MAX_VISIBLE_DEVIATIONS = 3;
const LONG_DETAIL_CHARS = 120;
const LONG_MESSAGE_CHARS = 240;
const LONG_MESSAGE_LINES = 4;

const cleanText = (value: string) => value.trim().replace(/\.{2,}$/, ".");

/** Splits semicolon- or newline-separated deviation entries without breaking inside parentheses. */
function splitEntries(body: string): string[] {
  const entries: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (depth === 0 && (ch === ";" || ch === "\n")) {
      // A semicolon inside a description can separate clauses of the same point.
      if (ch === ";" && !/^\s*[^:;\n]{2,90}:\s+/.test(body.slice(i + 1))) continue;
      const part = cleanText(body.slice(start, i));
      if (part) entries.push(part);
      start = i + 1;
    }
  }
  const tail = cleanText(body.slice(start));
  if (tail) entries.push(tail);
  return entries;
}

/**
 * Parses verbose `"Made differently from what you agreed: A: ...; B: ... Is that what you want?"`
 * text into a scannable list of labeled items. Returns null for ordinary messages.
 */
export function parseDeviationMessage(
  text: string,
  parts?: readonly string[] | null,
): ParsedDeviationMessage | null {
  const trimmed = text.trim();
  if (!DEVIATION_PREFIX.test(trimmed)) return null;
  let body = trimmed.replace(DEVIATION_PREFIX, "");
  let footer: string | null = null;
  const footerMatch = DEVIATION_FOOTER.exec(body);
  if (footerMatch) {
    footer = footerMatch[1] ?? null;
    body = body.slice(0, footerMatch.index).trim();
  }
  const rawItems = splitEntries(body);
  if (rawItems.length === 0) return null;
  const items: ParsedDeviationItem[] = rawItems.map((entry) => {
    const match = /^([^:\n]{2,90}):\s+(.+)$/s.exec(entry);
    if (!match) return { label: null, detail: cleanText(entry) };
    return { label: match[1]!.trim(), detail: cleanText(match[2]!) };
  });
  // A partial answer narrows parts but leaves the full original message intact.
  // Filter only when the labels match every outstanding part exactly.
  const remaining = parts?.length
    ? items.filter((entry) => entry.label && parts.includes(entry.label))
    : [];
  const exact =
    remaining.length > 0 &&
    items.every((entry) => entry.label) &&
    parts?.every((part) => remaining.some((entry) => entry.label === part));
  return {
    intro: "What fell short",
    items: exact ? remaining : items,
    footer,
  };
}

export function isLongDeviationList(parsed: ParsedDeviationMessage): boolean {
  return (
    parsed.items.length > MAX_VISIBLE_DEVIATIONS ||
    parsed.items.some((item) => item.detail.length > LONG_DETAIL_CHARS)
  );
}

export function isLongCheckText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length > LONG_MESSAGE_CHARS) return true;
  return trimmed.split(/\r?\n/).length > LONG_MESSAGE_LINES;
}

export const COMPACT_DEVIATION_COUNT = MAX_VISIBLE_DEVIATIONS;
