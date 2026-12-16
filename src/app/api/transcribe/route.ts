import { NextResponse } from "next/server";
import type { TranscribeResponse } from "@/lib/ai/contracts";
import { CHUNK_SECONDS, SAMPLE_RATE } from "@/lib/audio/limits";
import { rateLimit } from "@/lib/server/rateLimit";
import { apiError, badRequest } from "@/lib/server/http";
import { transcribe } from "@/lib/server/openai";

export const runtime = "nodejs";
export const maxDuration = 300;

/** One piece of audio: the 44-byte header plus 2 minutes (and a little slack). */
const MAX_AUDIO_BYTES = 44 + (CHUNK_SECONDS + 1) * SAMPLE_RATE * 2;

/**
 * Only the exact WAV format the app makes is accepted, so the byte size really does tell the
 * length. A compressed file could otherwise pack hours of audio into one request.
 */
async function isAppAudio(audio: Blob): Promise<boolean> {
  if (audio.size <= 44) return false;
  const v = new DataView(await audio.slice(0, 44).arrayBuffer());
  const tag = (at: number) => String.fromCharCode(...[0, 1, 2, 3].map((i) => v.getUint8(at + i)));
  return (
    tag(0) === "RIFF" && tag(8) === "WAVE" && tag(12) === "fmt " && tag(36) === "data" &&
    v.getUint32(16, true) === 16 && v.getUint16(20, true) === 1 && v.getUint16(22, true) === 1 &&
    v.getUint32(24, true) === SAMPLE_RATE && v.getUint32(28, true) === SAMPLE_RATE * 2 &&
    v.getUint16(32, true) === 2 && v.getUint16(34, true) === 16 && v.getUint32(40, true) === audio.size - 44
  );
}

export async function POST(req: Request) {
  const limited = rateLimit(req, "transcribe");
  if (limited) return limited;
  try {
    const t0 = performance.now();
    const form = await req.formData();
    const audio = form.get("audio");
    if (!(audio instanceof Blob) || audio.size === 0) return badRequest("No audio was provided.");
    if (audio.size > MAX_AUDIO_BYTES) return badRequest("That audio chunk is too large.");
    if (!(await isAppAudio(audio))) return badRequest("That audio isn’t in the expected format.");
    const course = String(form.get("courseName") ?? "").slice(0, 120);

    const segments = await transcribe(
      audio,
      course ? `Lecture: ${course}.` : undefined,
      req.signal,
    );
    const cues = segments
      .filter((s) => s.text.trim() && (s.no_speech_prob ?? 0) < 0.9)
      .map((s) => ({ start: s.start, end: s.end, text: s.text.trim() }));
    console.info(
      `[timing] transcribe: ${(audio.size / 1e6).toFixed(1)}MB ${Math.round(performance.now() - t0)}ms, ${cues.length} cues`,
    );
    return NextResponse.json({ cues } satisfies TranscribeResponse);
  } catch (e) {
    return apiError(e);
  }
}
