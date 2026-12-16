/** Checks what is inside a file, so a renamed file of another type is turned away early. */
import { unzipSync } from "fflate";
import { ACCEPTED_LABEL, docKindOf } from "./documents";

const head = async (file: File, n: number) => new Uint8Array(await file.slice(0, n).arrayBuffer());
const ascii = (b: Uint8Array) => String.fromCharCode(...b);

export async function videoContentProblem(file: File): Promise<string | null> {
  return ascii((await head(file, 12)).subarray(4, 8)) === "ftyp"
    ? null
    : `“${file.name}” isn’t really an MP4 video. Export or convert the lecture to .mp4 and try again.`;
}

export async function documentContentProblem(file: File): Promise<string | null> {
  const kind = docKindOf(file.name, file.type);
  const wrong = `“${file.name}” doesn’t match its file type, or is damaged. Accepted: ${ACCEPTED_LABEL}.`;
  if (!kind) return wrong;
  if (kind === "pdf") return ascii(await head(file, 1024)).includes("%PDF-") ? null : wrong;
  if (kind === "pptx" || kind === "docx") {
    const main = kind === "pptx" ? "ppt/presentation.xml" : "word/document.xml";
    let found = false;
    try {
      // Only reads the list of parts; nothing is unpacked.
      unzipSync(new Uint8Array(await file.arrayBuffer()), {
        filter: (f) => {
          found ||= f.name === main;
          return false;
        },
      });
    } catch {
      return wrong;
    }
    return found ? null : wrong;
  }
  // Text, Markdown and code must be plain text.
  return (await head(file, 8192)).includes(0) ? wrong : null;
}
