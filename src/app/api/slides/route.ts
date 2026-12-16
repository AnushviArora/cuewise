import { NextResponse } from "next/server";
import type { TermsRequest, TermsResponse } from "@/lib/ai/contracts";
import type { SlideTerm, SlideTermKind } from "@/lib/captions/types";
import { ACCEPTED_LABEL, docKindOf } from "@/lib/documents";
import { MAX_CHARS_PER_DOC, TOTAL_CHAR_BUDGET } from "@/lib/parse/limits";
import { getOpenAIKey } from "@/lib/server/env";
import { rateLimit } from "@/lib/server/rateLimit";
import { apiError, badRequest, OpenAIError, redact } from "@/lib/server/http";
import { chatJsonRaw } from "@/lib/server/openai";
import { MAX_SLIDES_FILES } from "@/lib/validation";

export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * The browser reads the documents and sends only their text. Each one is checked in its own
 * small OpenAI request (several run at once), so replies stay short and can't be cut off.
 */
const TERMS_PER_DOC = 60;
const DOC_REPLY_TOKENS = 1_800;
const PARALLEL_DOCS = 5;

const SYSTEM = `You build a glossary from lecture documents (slides, lecture notes, handouts), to help fix speech-to-text errors.
List words and short phrases that a speech recognizer would likely get wrong:
- "name": people, authors, places, organizations, product names, and terms named after people (Gram-Schmidt, Cayley-Hamilton)
- "technical": technical vocabulary, notation read aloud, acronyms, foreign or Latinized terms
- "course": course-specific jargon and coined terms
Rules: copy each term EXACTLY as spelled in the documents. Skip common everyday English words, boilerplate, page numbers and URLs. Max 4 words per term. No duplicates across documents. Order the list by importance: terms that are central to the lecture or appear in several documents come first.`;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["terms"],
  properties: {
    terms: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["term", "kind"],
        properties: {
          term: { type: "string" },
          kind: { type: "string", enum: ["name", "technical", "course"] },
        },
      },
    },
  },
} as const;

/** Runs `fn` over `items`, at most `limit` at a time, keeping result order. */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

/** Pulls whole {term, kind} objects out of a reply that was cut off mid-way. */
function salvageTerms(content: string): SlideTerm[] {
  const re = /\{\s*"term"\s*:\s*("(?:[^"\\]|\\.)*")\s*,\s*"kind"\s*:\s*"(name|technical|course)"\s*\}/g;
  return [...content.matchAll(re)].map((m) => ({ term: JSON.parse(m[1]) as string, kind: m[2] as SlideTermKind }));
}

async function termsForDoc(
  name: string,
  text: string,
  course: string,
  signal: AbortSignal,
): Promise<SlideTerm[]> {
  const { content, finishReason } = await chatJsonRaw({
    system: SYSTEM,
    user: `Course: ${course || "(unknown)"}\nReturn at most ${TERMS_PER_DOC} terms.\n\n=== ${name} ===\n${text}`,
    schemaName: "slide_terms",
    schema: SCHEMA,
    maxTokens: DOC_REPLY_TOKENS,
    signal,
  });
  let raw: SlideTerm[] | null = null;
  if (finishReason !== "length") {
    try {
      raw = (JSON.parse(content) as { terms: SlideTerm[] }).terms;
    } catch {
      /* fall through to salvage */
    }
  }
  // A cut-off reply still holds complete terms: keep those instead of failing.
  const list = (raw ?? salvageTerms(content)).filter((t) => typeof t.term === "string" && t.term.trim());
  if (list.length === 0) throw new OpenAIError(502, "no usable terms", "bad_output");
  return list.slice(0, TERMS_PER_DOC).map((t) => ({ term: t.term.trim(), kind: t.kind }));
}

export async function POST(req: Request) {
  const limited = rateLimit(req, "slides");
  if (limited) return limited;
  try {
    const t0 = performance.now();
    getOpenAIKey(); // fail fast with a friendly error
    const body = (await req.json().catch(() => null)) as TermsRequest | null;
    if (!body || !Array.isArray(body.documents) || body.documents.length === 0) return badRequest("Invalid request.");
    if (body.documents.length > MAX_SLIDES_FILES) {
      return badRequest(`You can add up to ${MAX_SLIDES_FILES} documents.`);
    }
    let budget = TOTAL_CHAR_BUDGET;
    const docs: { name: string; text: string }[] = [];
    for (const d of body.documents) {
      if (typeof d?.name !== "string" || typeof d.text !== "string" || !d.text) return badRequest("Invalid request.");
      if (!docKindOf(d.name)) return badRequest(`That file type isn’t supported. Accepted: ${ACCEPTED_LABEL}.`);
      const text = d.text.slice(0, Math.min(MAX_CHARS_PER_DOC, budget));
      budget -= text.length;
      if (text) docs.push({ name: d.name.slice(0, 200), text });
    }
    const course = String(body.courseName ?? "").slice(0, 120);

    let firstError: unknown;
    const lists = await mapPool(docs, PARALLEL_DOCS, async (d) => {
      try {
        return { name: d.name, terms: await termsForDoc(d.name, d.text, course, req.signal) };
      } catch (e) {
        if (req.signal.aborted) throw e;
        console.error(`[slides] "${d.name}" failed:`, redact(e instanceof Error ? e.message : String(e)));
        firstError ??= e;
        return { name: d.name, terms: null };
      }
    });
    // Only a failure when nothing at all (not even names from code files) could be learned.
    if (lists.every((l) => l.terms === null) && !body.hasCodeTerms) throw firstError;

    console.info(`[timing] slides: terms for ${docs.length} docs ${Math.round(performance.now() - t0)}ms`);
    return NextResponse.json({ lists } satisfies TermsResponse);
  } catch (e) {
    return apiError(e);
  }
}
