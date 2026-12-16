/** Audio sizes shared by the browser and /api/transcribe. */
export const SAMPLE_RATE = 16_000; // plenty for speech, and keeps files small
/** 2 min of 16 kHz mono 16-bit WAV ≈ 3.8 MB, under Vercel's 4.5 MB request limit. */
export const CHUNK_SECONDS = 120;
/** Each piece repeats this much of the one before, so words at the edges aren't lost. */
export const OVERLAP_SECONDS = 2;
export const MAX_LECTURE_MINUTES = 90;
