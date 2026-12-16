import "server-only";
import { NextResponse } from "next/server";

/**
 * Requests each visitor may make per hour. Counted in this server's memory: free, but each
 * running copy counts separately and a restart clears it. Not a hard spending cap.
 */
const PER_HOUR = {
  transcribe: 100, // 2-minute pieces, so about 3 hours of audio
  slides: 20,
  correct: 200,
  embed: 150,
  ask: 40,
};
const HOUR = 60 * 60 * 1000;
const hits = new Map<string, number[]>();

/** Returns a 429 response when this visitor is over the limit, otherwise null. */
export function rateLimit(req: Request, route: keyof typeof PER_HOUR) {
  // Vercel sets these itself, so a visitor can't fake them there.
  const ip = req.headers.get("x-real-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? "local";
  const now = Date.now();
  if (hits.size > 5_000) {
    for (const [k, times] of hits) if (now - times[times.length - 1] >= HOUR) hits.delete(k);
  }
  const key = `${route}:${ip}`;
  const recent = (hits.get(key) ?? []).filter((t) => now - t < HOUR);
  if (recent.length >= PER_HOUR[route]) {
    hits.set(key, recent);
    return NextResponse.json(
      { error: "rate_limited", message: "You’ve hit the limit for now, please try again later." },
      { status: 429, headers: { "Retry-After": String(Math.ceil((recent[0] + HOUR - now) / 1000)) } },
    );
  }
  recent.push(now);
  hits.set(key, recent);
  return null;
}
