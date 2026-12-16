import "server-only";
import { NextResponse } from "next/server";
import { MissingKeyError } from "./env";

const UNAVAILABLE = "Cuewise’s AI service isn’t available right now. Please try again later.";

/** Removes anything that looks like an API key before it reaches the server log. */
export const redact = (s: string) => s.replace(/sk-[A-Za-z0-9_\-*]{4,}/g, "sk-[hidden]");

/** An error from OpenAI, carrying its HTTP status. */
export class OpenAIError extends Error {
  constructor(
    public status: number,
    detail: string,
    /** "truncated": the reply hit the output limit. "timeout": we stopped waiting. */
    public kind?: "truncated" | "timeout" | "bad_output",
  ) {
    super(detail);
  }
}

export function badRequest(message: string) {
  return NextResponse.json({ error: "bad_request", message }, { status: 400 });
}

/** Maps any thrown error to a friendly JSON response. Never leaks the key or raw upstream bodies. */
export function apiError(err: unknown) {
  if (err instanceof MissingKeyError) {
    console.error("[api] OPENAI_API_KEY is not set (see .env.example).");
    return NextResponse.json({ error: "unavailable", message: UNAVAILABLE }, { status: 503 });
  }
  if (err instanceof OpenAIError) {
    const s = err.status;
    const message =
      err.kind === "timeout"
        ? "The AI took too long to answer. Nothing was lost. Try again in a moment."
        : err.kind === "truncated" || err.kind === "bad_output"
          ? "The AI’s answer came back incomplete. Nothing was lost. Try again; it will check in smaller pieces."
          : s === 401
        ? UNAVAILABLE
        : s === 429
          ? "The AI service is busy right now. Please try again in a little while."
          : s === 413
            ? "That audio was too large. Try a shorter clip."
            : s >= 500
              ? "The AI service is having trouble right now. Please try again in a moment."
              : "That request couldn’t be processed. Please try again.";
    console.error(`[openai] ${s}: ${redact(err.message)}`);
    return NextResponse.json({ error: "openai_error", message }, { status: s === 401 ? 502 : s });
  }
  console.error("[api]", redact(err instanceof Error ? (err.stack ?? err.message) : String(err)));
  return NextResponse.json(
    { error: "internal", message: "Something went wrong on our side. Please try again." },
    { status: 500 },
  );
}
