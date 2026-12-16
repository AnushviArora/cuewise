/** Joins the transcripts of overlapping audio pieces without repeating words. */
export interface Segment {
  start: number;
  end: number;
  text: string;
}
export interface Piece {
  /** Where this piece starts in the lecture, in seconds. */
  offset: number;
  /** Seconds at its start that repeat the end of the previous piece. */
  overlap: number;
  /** Times already measured from the start of the lecture. */
  segments: Segment[];
}

const MAX_REPEAT_WORDS = 20;
const plain = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const split = (t: string) => t.split(/\s+/).filter(Boolean);

export function stitch(pieces: Piece[]): Segment[] {
  const out: Segment[] = [];
  for (const piece of pieces) {
    const repeatedUntil = piece.offset + piece.overlap;
    const segments = [...piece.segments].sort((a, b) => a.start - b.start);
    let atEdge = piece.overlap > 0 && out.length > 0;
    for (const s of segments) {
      if (!atEdge || s.start >= repeatedUntil) {
        atEdge = false;
        out.push(s);
        continue;
      }
      const last = out[out.length - 1];
      const before = split(out.slice(-3).map((x) => x.text).join(" ")).map(plain);
      const words = split(s.text);
      const head = words.map(plain);
      // How many words at the start of this segment were already said at the end of the last piece.
      // A word cut in half at an edge is often misheard, so allow one stray word at the end
      // of the earlier piece (`cut`) or at the start of this one (`lead`).
      let used = 0;
      for (const [cut, lead] of [[0, 0], [1, 0], [0, 1]]) {
        const tail = before.slice(0, before.length - cut);
        const from = head.slice(lead);
        // With a stray word, ask for at least two matching words.
        for (let n = Math.min(tail.length, from.length, MAX_REPEAT_WORDS); n > cut + lead; n--) {
          if (tail.slice(-n).join(" ") === from.slice(0, n).join(" ")) {
            used = lead + n;
            if (cut) last.text = split(last.text).slice(0, -1).join(" ");
            break;
          }
        }
        if (used) break;
      }
      const rest = words.slice(used).join(" ");
      // Wholly inside the repeated audio: the earlier piece already has it.
      if (!rest || s.end <= repeatedUntil + 0.3) continue;
      out.push({ start: Math.max(s.start, Math.min(last.end, s.end)), end: s.end, text: rest });
      atEdge = false;
    }
  }
  return out.filter((s) => s.text);
}
