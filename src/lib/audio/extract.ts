import { UserError } from "@/lib/errors";
import { CHUNK_SECONDS, MAX_LECTURE_MINUTES, OVERLAP_SECONDS, SAMPLE_RATE } from "./limits";

/** A chunk may end up to this much early, to cut in a pause instead of mid-word. */
const CUT_SEARCH_SECONDS = 5;

export interface AudioChunk {
  blob: Blob;
  /** Where this chunk starts in the video, in seconds. */
  offset: number;
  /** Seconds at its start that repeat the end of the previous chunk. */
  overlap: number;
}

function encodeWav(samples: Float32Array): Blob {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, SAMPLE_RATE, true);
  v.setUint32(28, SAMPLE_RATE * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: "audio/wav" });
}

/** The middle of the quietest 0.2 s in the few seconds before `limit`. */
function quietCut(samples: Float32Array, limit: number, rate: number): number {
  const win = Math.round(rate * 0.2);
  let best = limit;
  let lowest = Infinity;
  for (let at = limit - CUT_SEARCH_SECONDS * rate; at + win <= limit; at += win) {
    let energy = 0;
    for (let i = at; i < at + win; i++) energy += samples[i] * samples[i];
    if (energy < lowest) {
      lowest = energy;
      best = at + Math.floor(win / 2);
    }
  }
  return best;
}

/**
 * Decodes the video's audio track in the browser and returns 16 kHz mono WAV chunks.
 * The video itself never leaves the device — only these small audio chunks are sent.
 * Prototype limit: the whole track is decoded in memory, so very long lectures are heavy.
 */
export async function extractAudioChunks(file: File): Promise<AudioChunk[]> {
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx({ sampleRate: SAMPLE_RATE });
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new UserError(
      "Couldn’t read the audio from this video. It may have no audio track, or be too large for the browser to decode — try a shorter clip.",
    );
  } finally {
    void ctx.close();
  }

  if (decoded.duration > MAX_LECTURE_MINUTES * 60) {
    throw new UserError(
      `This lecture is ${Math.ceil(decoded.duration / 60)} minutes long. The limit is ${MAX_LECTURE_MINUTES} minutes, so split it and upload one part.`,
    );
  }

  // Mix down to mono.
  const mono = new Float32Array(decoded.length);
  for (let c = 0; c < decoded.numberOfChannels; c++) {
    const data = decoded.getChannelData(c);
    for (let i = 0; i < mono.length; i++) mono[i] += data[i] / decoded.numberOfChannels;
  }

  const size = CHUNK_SECONDS * decoded.sampleRate;
  const chunks: AudioChunk[] = [];
  for (let start = 0; start < mono.length; ) {
    const end = start + size >= mono.length ? mono.length : quietCut(mono, start + size, decoded.sampleRate);
    chunks.push({
      blob: encodeWav(mono.subarray(start, end)),
      offset: start / decoded.sampleRate,
      overlap: start === 0 ? 0 : OVERLAP_SECONDS,
    });
    if (end === mono.length) break;
    start = end - OVERLAP_SECONDS * decoded.sampleRate;
  }
  return chunks;
}
