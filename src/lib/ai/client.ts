import { UserError } from "@/lib/errors";
import type {
  ApiError,
  AskRequest,
  AskResponse,
  CorrectRequest,
  CorrectResponse,
  EmbedRequest,
  EmbedResponse,
  SlidesResponse,
  TermsRequest,
  TermsResponse,
  TranscribeResponse,
} from "./contracts";

/** Failure from our API. `retryable` = worth trying again automatically (busy / timeout / network). */
export class ApiRequestError extends UserError {
  constructor(
    message: string,
    public status: number,
    public code?: string,
  ) {
    super(message);
  }
  get retryable() {
    if (this.code === "rate_limited") return false;
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

async function post<TReq extends object, TRes>(
  url: string,
  body: TReq | FormData,
  signal?: AbortSignal,
): Promise<TRes> {
  const isForm = body instanceof FormData;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: isForm ? undefined : { "Content-Type": "application/json" },
      body: isForm ? body : JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw e; // cancelled on purpose, not a network failure
    throw new ApiRequestError("Couldn’t reach the server. Check your internet connection and try again.", 0);
  }
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as ApiError | null;
    throw new ApiRequestError(err?.message ?? "Something went wrong. Please try again.", res.status, err?.error);
  }
  return (await res.json()) as TRes;
}

/** Browser-side wrappers. They only talk to our own API routes — never to OpenAI. */
export const embedTexts = (texts: string[], signal?: AbortSignal) =>
  post<EmbedRequest, EmbedResponse>("/api/embed", { texts }, signal).then((r) => r.vectors);

/** Asks a question; the answer comes back as labeled parts (lecture / materials / general). */
export const askLecture = (req: AskRequest, signal?: AbortSignal) =>
  post<AskRequest, AskResponse>("/api/ask", req, signal);

export function transcribeChunk(audio: Blob, courseName: string, signal?: AbortSignal) {
  const form = new FormData();
  form.append("audio", audio, "audio.wav");
  form.append("courseName", courseName);
  return post<FormData, TranscribeResponse>("/api/transcribe", form, signal);
}

/** Reads the documents here in the browser, then sends only their text to be checked. */
export async function extractSlideTerms(
  slides: File[],
  courseName: string,
  signal?: AbortSignal,
): Promise<SlidesResponse> {
  // Loaded only when there are documents, to keep the first page light.
  const { readDocuments, mergeTerms } = await import("@/lib/parse/slides");
  const { toCheck, codeLists, documentsUsed, skipped, pages } = await readDocuments(slides);
  signal?.throwIfAborted();
  const { lists } = toCheck.length
    ? await post<TermsRequest, TermsResponse>(
        "/api/slides",
        { courseName, documents: toCheck, hasCodeTerms: codeLists.length > 0 },
        signal,
      )
    : { lists: [] as TermsResponse["lists"] };
  return {
    terms: mergeTerms([...lists.map((l) => l.terms ?? []), ...codeLists]),
    documentsUsed,
    skipped,
    failed: lists.filter((l) => l.terms === null).map((l) => l.name),
    pages,
  };
}

export const correctCues = (req: CorrectRequest, signal?: AbortSignal) =>
  post<CorrectRequest, CorrectResponse>("/api/correct", req, signal);
