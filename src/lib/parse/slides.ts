/**
 * Reads uploaded documents IN THE BROWSER. Only their text is sent to the server, so large
 * files never hit the host's request size limit (4.5 MB on Vercel).
 */
import { extractText, getDocumentProxy } from "unpdf";
import type { SlidePage, SlideTerm } from "@/lib/captions/types";
import { docKindOf, type DocKind } from "@/lib/documents";
import { DocumentError, parseDocument, type Unit } from ".";
import { MAX_CHARS_PER_DOC, TOTAL_CHAR_BUDGET } from "./limits";

const MAX_TERMS = 150;
/** Page text kept for answering questions (with slide numbers). */
const MAX_PAGE_CHARS = 2_000;
const MAX_PAGES_TOTAL_CHARS = 400_000;

/** Drops repeated headers/footers and tiny lines so the budget goes to real content. */
function condense(pages: string[], seen: Set<string>): string {
  const out: string[] = [];
  for (const page of pages) {
    for (const raw of page.split("\n")) {
      const line = raw.replace(/\s+/g, " ").trim();
      if (line.length < 3 || /^\d+$/.test(line)) continue;
      const key = line.toLowerCase();
      if (seen.has(key)) continue; // same line already seen in this or another document
      seen.add(key);
      out.push(line);
    }
  }
  return out.join("\n");
}

/** Fair-share split: short documents keep all their text, long ones share what's left. */
function allocate(lengths: number[], budget: number): number[] {
  const order = lengths.map((len, i) => ({ len, i })).sort((a, b) => a.len - b.len);
  const caps = new Array<number>(lengths.length).fill(0);
  let left = budget;
  order.forEach(({ len, i }, k) => {
    const share = Math.floor(left / (order.length - k));
    caps[i] = Math.min(len, share);
    left -= caps[i];
  });
  return caps;
}

/** Per-page text for citing slide numbers. Lines repeated across many pages (headers/footers) are dropped. */
function cleanPages(name: string, pages: string[]): SlidePage[] {
  const rows = pages.map((p) => p.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean));
  const freq = new Map<string, number>();
  for (const ls of rows) for (const l of new Set(ls.map((x) => x.toLowerCase()))) freq.set(l, (freq.get(l) ?? 0) + 1);
  const boilerplate = (l: string) =>
    /^\d+$/.test(l) || (pages.length >= 4 && (freq.get(l.toLowerCase()) ?? 0) >= Math.max(3, pages.length * 0.4));
  return rows
    .map((ls, i) => ({ doc: name, page: i + 1, text: ls.filter((l) => !boilerplate(l)).join("\n").slice(0, MAX_PAGE_CHARS) }))
    .filter((p) => p.text.replace(/\s+/g, "").length >= 20);
}

/**
 * Merges per-document term lists round-robin so every document is represented, then
 * de-duplicates (case/punctuation-insensitive), keeping each document's relevance order.
 */
export function mergeTerms(lists: SlideTerm[][]): SlideTerm[] {
  const seen = new Set<string>();
  const terms: SlideTerm[] = [];
  for (let rank = 0; terms.length < MAX_TERMS; rank++) {
    let any = false;
    for (const list of lists) {
      const t = list[rank];
      if (!t) continue;
      any = true;
      const key = t.term.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
      if (!key || seen.has(key)) continue;
      seen.add(key);
      terms.push(t);
      if (terms.length >= MAX_TERMS) break;
    }
    if (!any) break;
  }
  return terms;
}

interface Extracted {
  name: string;
  kind: DocKind;
  /** Text per page (PDF) or per passage (other formats). */
  pages: string[];
  /** Non-PDF formats: passages with their locators ("Slide 7", "lines 12-30"). */
  units?: Unit[];
  /** Code files: names found in the file itself (no AI needed). */
  codeTerms: SlideTerm[];
  ok: boolean;
}

async function readOne(file: File): Promise<Extracted> {
  const kind = docKindOf(file.name, file.type) as DocKind;
  if (kind !== "pdf") {
    // PowerPoint, Word, Markdown, text and code: read as plain text, never executed.
    try {
      const parsed = await parseDocument(file, kind);
      return { name: file.name, kind, pages: parsed.units.map((u) => u.text), units: parsed.units, codeTerms: parsed.terms, ok: true };
    } catch (e) {
      if (!(e instanceof DocumentError)) throw e;
      return { name: file.name, kind, pages: [], units: [], codeTerms: [], ok: false };
    }
  }
  try {
    const pdf = await getDocumentProxy(new Uint8Array(await file.arrayBuffer()));
    const out = await extractText(pdf, { mergePages: false });
    return { name: file.name, kind, pages: out.text, codeTerms: [], ok: true };
  } catch {
    return { name: file.name, kind, pages: [], codeTerms: [], ok: false };
  }
}

export interface ReadDocuments {
  /** Trimmed text of each document that needs the AI term check. */
  toCheck: { name: string; text: string }[];
  /** Names found directly in code files (no AI needed). */
  codeLists: SlideTerm[][];
  documentsUsed: number;
  skipped: string[];
  pages: SlidePage[];
}

export async function readDocuments(files: File[]): Promise<ReadDocuments> {
  // One at a time, so several large files aren't all held in memory at once.
  const extracted: Extracted[] = [];
  for (const file of files) extracted.push(await readOne(file));
  if (extracted.every((d) => !d.ok)) {
    throw new DocumentError(
      extracted.every((d) => d.kind === "pdf")
        ? "Those PDFs couldn’t be read. Try re-exporting them as PDF."
        : "Those documents couldn’t be read. They may be corrupted, password-protected or empty.",
    );
  }

  const seenLines = new Set<string>();
  const docs = extracted.map((d) => ({
    name: d.name,
    // Judged before de-duplication, so a copy of another document isn't called "unreadable".
    readable: d.pages.join("").replace(/\s+/g, "").length >= 20,
    // Code files teach us names directly (below), so they skip the AI term extraction.
    text: d.kind === "code" ? "" : condense(d.pages, seenLines),
  }));
  // Scanned/image-only documents have almost no text layer.
  const readable = docs.filter((d) => d.readable);
  const skipped = docs.filter((d) => !d.readable).map((d) => d.name);
  const usable = readable.filter((d) => d.text.length > 0); // text left after de-dup
  let budget = MAX_PAGES_TOTAL_CHARS;
  const pages: SlidePage[] = [];
  for (const d of extracted) {
    if (!d.ok || !readable.some((r) => r.name === d.name)) continue;
    const own: SlidePage[] = d.units
      ? d.units.map((u, i) => ({ doc: d.name, page: i + 1, text: u.text, locator: u.locator }))
      : cleanPages(d.name, d.pages);
    for (const p of own) {
      if (budget < p.text.length) break;
      budget -= p.text.length;
      pages.push(p);
    }
  }
  // Names from code files (function, class and variable names), most important first.
  const codeLists = extracted
    .filter((d) => d.ok && d.kind === "code" && d.codeTerms.length > 0 && readable.some((r) => r.name === d.name))
    .map((d) => d.codeTerms);

  const caps = allocate(
    usable.map((d) => Math.min(d.text.length, MAX_CHARS_PER_DOC)),
    TOTAL_CHAR_BUDGET,
  );
  return {
    toCheck: usable.map((d, i) => ({ name: d.name, text: d.text.slice(0, caps[i]) })),
    codeLists,
    documentsUsed: readable.length,
    skipped,
    pages,
  };
}
