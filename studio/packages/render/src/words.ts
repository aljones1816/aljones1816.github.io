/**
 * Word count for a Markdown body, shared by the studio app and the Worker. It ignores directive
 * fences, image syntax, link targets and markup characters.
 *
 * Linear time by construction (REVIEW_SECURITY SEC-07). The earlier version used
 * `/\]\([^)]*\)/g`, which rescans to the end of the input for every `](` that has no closing `)`.
 * That is quadratic: 60 KB of `](` cost more than 600 ms. Here the closing `]` and `)` come from
 * next-index tables built in one backwards pass, so each pass reads each character a bounded
 * number of times. For any input the result is the same as the old regex chain.
 */
const FENCE_LINE = /^ {0,3}:{2,}.*$/gm; // linear: anchored at line starts, `.` stops at line ends
const MARKUP = /[#>*_`~|[\]-]/g;
const WORDY = /[\p{L}\p{N}]/u;

export function wordCount(body: string): number {
  let text = body.replace(FENCE_LINE, " ");
  text = stripTargets(text, true); // ![alt](src)
  text = stripTargets(text, false); // ](href)
  text = text.replace(MARKUP, " ");
  let n = 0;
  for (const w of text.split(/\s+/)) if (w && WORDY.test(w)) n++;
  return n;
}

/** Index of the first `ch` at or after each position (`-1` if none), in one backwards pass. */
function nextIndex(s: string, ch: number): Int32Array {
  const out = new Int32Array(s.length + 1);
  let next = -1;
  out[s.length] = -1;
  for (let i = s.length - 1; i >= 0; i--) {
    if (s.charCodeAt(i) === ch) next = i;
    out[i] = next;
  }
  return out;
}

const BANG = 33, OPEN_SQ = 91, CLOSE_SQ = 93, OPEN_PAREN = 40, CLOSE_PAREN = 41;

/**
 * Replaces each left-to-right, non-overlapping match with one space:
 * - `images` true: `/!\[[^\]]*\]\([^)]*\)/g`;
 * - `images` false: `/\]\([^)]*\)/g`.
 */
function stripTargets(s: string, images: boolean): string {
  const paren = nextIndex(s, CLOSE_PAREN);
  const square = images ? nextIndex(s, CLOSE_SQ) : null;
  let out = "";
  let last = 0;
  let i = 0;
  while (i < s.length) {
    let end = -1;
    if (images) {
      if (s.charCodeAt(i) === BANG && s.charCodeAt(i + 1) === OPEN_SQ) {
        const j = square![i + 2] ?? -1;
        if (j >= 0 && s.charCodeAt(j + 1) === OPEN_PAREN) end = paren[j + 2] ?? -1;
      }
    } else if (s.charCodeAt(i) === CLOSE_SQ && s.charCodeAt(i + 1) === OPEN_PAREN) {
      end = paren[i + 2] ?? -1;
    }
    if (end >= 0) {
      out += s.slice(last, i) + " ";
      last = i = end + 1;
    } else i++;
  }
  return last === 0 ? s : out + s.slice(last);
}
