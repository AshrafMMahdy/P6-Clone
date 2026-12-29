/**
 * The answer-size rule (item 26, owner 2026-11-28: "Answer Size - Agreed, unify it"): the White Hat IQ platform's own long-result
 * rule, copied from its shared/chat-engine/server/resultCap.ts so that ScheduleCraft holds the same rule when it runs without the
 * platform (the desktop app, an outside agent on its MCP). An answer over the limit is cut BY STRUCTURE — lists to their first
 * items with a count of the rest, long text clipped in the middle — and the whole answer is in a file whose path the answer names.
 * Behind the platform an answer ScheduleCraft has cut already fits the platform's rule, so it is never cut twice.
 */

const MORE = (n: number): string => `… +${n} more (the whole answer is in the file named by result_truncated)`;

/** One structural pass: arrays longer than `arrayKeep` lose their tail, strings longer than `stringKeep` their middle. */
function shrink(value: unknown, arrayKeep: number, stringKeep: number): unknown {
  if (typeof value === 'string') {
    if (value.length <= stringKeep) return value;
    const head = Math.floor(stringKeep * 0.75), tail = stringKeep - head;
    return `${value.slice(0, head)} …[${value.length - stringKeep} characters cut]… ${value.slice(-tail)}`;
  }
  if (Array.isArray(value)) {
    const kept = value.slice(0, arrayKeep).map((v) => shrink(v, arrayKeep, stringKeep));
    return value.length > arrayKeep ? [...kept, MORE(value.length - arrayKeep)] : kept;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = shrink(v, arrayKeep, stringKeep);
    return out;
  }
  return value;
}

/** The platform's ladder (resultCap.ts): lists 50 → 20 → 8 → 3 → 1 items, text 4,000 → 1,500 → 500 → 200 → 80 characters, the
 *  first step that fits is taken; nothing fits (one enormous text, a flat object with thousands of keys): a plain cut of the JSON,
 *  never under the platform's floor of 8,192 characters. */
// AGREED LIMIT (owner, 2026-11-28): the ladder (50 / 20 / 8 / 3 / 1 items, 4,000 / 1,500 / 500 / 200 / 80 characters, ¾ head and ¼ tail), the 8,192-character
// floor and the 2,048 characters kept for the note (server.ts toolResult) — how an answer over the rule is cut — why: item 26 rule 2, "Answer Size - Agreed,
// unify it" — the platform's own steps (resultCap.ts; its floor agreed again 2026-12-15), arbitrary by agreement.
const LADDER: Array<[number, number]> = [[50, 4000], [20, 1500], [8, 500], [3, 200], [1, 80]];
const FLOOR_CHARS = 8 * 1024;

export interface CutAnswer { value: unknown; keptChars: number; itemsKept: number }

/** `out` (its JSON `text` is over `maxChars`) cut to at most `maxChars` characters of JSON, by structure. */
export function cutAnswer(out: unknown, text: string, maxChars: number): CutAnswer {
  for (const [arrayKeep, stringKeep] of LADDER) {
    const cut = shrink(out, arrayKeep, stringKeep);
    const s = JSON.stringify(cut);
    if (s.length <= maxChars) return { value: cut, keptChars: s.length, itemsKept: arrayKeep };
  }
  // the cut text goes into the answer as a string: its quotes and backslashes are escaped there, so the slice is sized by its
  // escaped length (a flat object of 20,000 keys came back at 172,838 characters: blind review, item 26)
  const limit = Math.max(FLOOR_CHARS, maxChars) - 200;
  let n = Math.min(text.length, limit);
  for (let esc = JSON.stringify(text.slice(0, n)).length; esc > limit && n > 0; esc = JSON.stringify(text.slice(0, n)).length) n = Math.max(0, Math.floor((n * limit) / esc) - 16);
  const plain = `${text.slice(0, n)} …[${text.length - n} characters cut]`;
  return { value: plain, keptChars: JSON.stringify(plain).length, itemsKept: 0 };
}

/** A page of a paged reading tool (an answer with an `offset` and a `next_offset`, its largest list the page's rows) larger than
 *  `maxChars`: the rows that fit, and `next_offset` right after them, so that paging on reads every row once (item 26: the page
 *  was cut by structure and kept the next_offset of the whole page — read_table kept 51 of 500 rows and named row 500 next).
 *  Null when the answer is not such a page, or its first row alone does not fit (the structure cut then applies). */
/** The key of a page's rows when `out` is a page of a paged reading tool: a numeric `offset`, its largest list the rows from that
 *  offset to `next_offset` (or, on the last page — next_offset null or left out — to `total` / `total_matches`). Null otherwise. */
export function pageKey(out: unknown): string | null {
  if (!out || typeof out !== 'object' || Array.isArray(out)) return null;
  const o = out as Record<string, unknown>;
  if (typeof o.offset !== 'number') return null;
  const lists = Object.entries(o).filter(([, v]) => Array.isArray(v)) as Array<[string, unknown[]]>;
  if (!lists.length) return null;
  const [key, rows] = lists.reduce((a, b) => (JSON.stringify(b[1]).length > JSON.stringify(a[1]).length ? b : a));
  const total = typeof o.total === 'number' ? o.total : typeof o.total_matches === 'number' ? o.total_matches : null;
  // (the last page of read_table leaves next_offset out; the others send null — item 26 blind review)
  const end = typeof o.next_offset === 'number' ? o.next_offset : o.next_offset == null ? total : null;
  return end != null && rows.length === end - o.offset ? key : null;   // its rows are the offsets the page names
}

export function fitPage(out: unknown, maxChars: number): Record<string, unknown> | null {
  const key = pageKey(out);
  if (!key) return null;
  const o = out as Record<string, unknown>;
  const rows = o[key] as unknown[];
  const note = (k: number) => `This page held ${rows.length} rows, more than one answer holds: rows ${o.offset as number} to ${(o.offset as number) + k - 1} are here, and next_offset continues right after them.`;
  const rest = JSON.stringify({ ...o, [key]: [], next_offset: (o.offset as number) + rows.length, page_cut: note(rows.length) }).length;
  let used = rest, k = 0;
  for (const r of rows) {
    const n = JSON.stringify(r).length + 1;
    if (used + n > maxChars) break;
    used += n; k++;
  }
  if (k === 0) return null;
  // (a page that says `truncated` says it now: list_wbs answered truncated: false beside a next_offset — item 26 blind review)
  return { ...o, [key]: rows.slice(0, k), ...(typeof o.shown === 'number' ? { shown: k } : {}), ...('truncated' in o ? { truncated: true } : {}), next_offset: (o.offset as number) + k, page_cut: note(k) };
}

/** A page cut by structure (its first row alone is larger than the rule): `next_offset` right after the rows the cut kept — those
 *  rows clipped, the whole page in the saved file — and said in `page_cut` (item 26 blind review: the cut kept the whole page's
 *  next_offset, so paging on skipped the rows the cut left out). `body` is the cut answer, `out` the whole one. */
export function pagedCut(out: unknown, body: Record<string, unknown>): Record<string, unknown> {
  const key = pageKey(out);
  if (!key || !Array.isArray(body[key])) return body;
  const o = out as Record<string, unknown>;
  const kept = (body[key] as unknown[]).filter((x) => !(typeof x === 'string' && x.startsWith('… +'))).length;
  const at = o.offset as number, whole = (o[key] as unknown[]).length;
  if (kept >= whole) return body;
  return {
    ...body,
    ...(typeof body.shown === 'number' ? { shown: kept } : {}),
    ...('truncated' in body ? { truncated: true } : {}),
    next_offset: at + kept,
    page_cut: `This page held ${whole} rows and its first row alone is larger than one answer: rows ${at} to ${at + kept - 1} are here, cut (the whole page is in the file result_truncated names), and next_offset continues right after them.`,
  };
}

/** The note a cut answer carries, so the caller knows it is partial and where the whole answer is (the platform's wording). */
export function truncationNote(originalChars: number, cut: CutAnswer, fullPath: string | null, ask: string): Record<string, unknown> {
  return {
    original_chars: originalChars,
    kept_chars: cut.keptChars,
    ...(fullPath ? { full_result_path: fullPath } : { full_result_missing: 'the whole answer could not be written to a file' }),
    note: `This answer was ${Math.round(originalChars / 1024)} KB — too large to read in one turn, so ${cut.itemsKept ? `lists were cut to their first ${cut.itemsKept} items and long text clipped` : 'it was cut to its first part'}.`
      + (fullPath ? ` The whole answer is saved at ${fullPath}: read the file for the rest${ask}.`
        : ` The whole answer could NOT be saved, so the cut part is not available anywhere: do not treat this as the whole answer${ask || ' — ask the tool for less'}.`),
  };
}
