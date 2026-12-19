// The story's index (Lorentz 2026-12-19, on "the cold hearth" in chapter 7 of The Cold Tin:
// "it's very technical..? Not that it's bad, I like it when books are a bit challenging, but I
// don't get it. For obscure pivotal things like that, let's add an index. We point it out in the
// image, and then describe what it is, what it's used for, etc. Objectively, not through the lens
// of the story").
//
// After the page cut, one cheap call reads the chapter's pages and picks at most three obscure
// things the chapter turns on: a craft's tool or term, an old custom, a phenomenon the characters
// read meaning into ("a fire with a cold heart"). Each entry is written as a reference book would
// write it: what the thing is, how it works, what it is used for, with no characters, no plot and
// no hints. The picture check of the painted sheet then boxes each entry that a picture shows, so
// the reader sees a small marker on the thing itself (engine lookSheet, `marks`).
// Entries live on the chapter (script.index); the reader builds the whole index from the chapters
// it has, so a reader never sees an entry from a chapter they have not reached.

const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
export const INDEX_PER_CHAPTER = 3;
export const keyOf = term => String(term || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function indexPrompt({ pages = [], known = [], n = 1, audience = 'adult' } = {}) {
  const system = [
    'You write the index at the back of an illustrated novel: short reference entries for the obscure things a chapter turns on, so a reader who has never worked a forge, sailed a ship or kept a ledger understands them.',
    `Pick 0 to ${INDEX_PER_CHAPTER} things from THIS chapter. Pick a thing only when both are true:`,
    '- OBSCURE: a well-read adult today would not know it, or would misread it: a trade\'s tool or term (a crucible, a mortise, banked coals), an old custom or office (an assayer, tally-sticks), a natural or technical phenomenon (why a fire burning coldest at its middle is wrong). Never an everyday thing (bread, an axe, a door, rain).',
    '- PIVOTAL: the chapter leans on it. A character reacts to it, a decision or a suspicion rests on it, or the reader must understand it to follow what happened. A word used once in passing does not count.',
    'A phrase can be the thing: if the pages describe a phenomenon in a figure of speech ("the fire has a cold heart"), the entry explains the real phenomenon behind it.',
    'Write each entry OBJECTIVELY, as an encyclopedia or a craft manual would, in the present tense:',
    '- "what": what it is, 1 or 2 plain sentences.',
    '- "how": how it works and what it is used for, or why it matters in its craft, 2 or 3 plain sentences. Concrete: materials, temperatures, sizes, who uses it.',
    '- Never mention the characters, places or events of the story, never say what it means for them, never hint at secrets or what comes next. No "in this story", no "here". The same entry would fit any book.',
    '- Things that exist in the real world (or did): describe them truthfully, as they really are.',
    '- Describe ONLY the real-world thing, even when the story gives it its own form: no named events, offices, ranks, fees, laws or customs of the story\'s world (an entry for "assay" explains assaying metal; it never mentions a guild\'s exam, a stamp or a fee from the pages). Never copy story names into an entry.',
    '- A thing the story invented (a made-up material, a custom of its own world): only if the pages state plainly what it is; then describe only that, as fact, adding nothing. If the pages leave it a mystery, leave it out: the index must never explain a mystery before the story does.',
    `- Write for ${audience === 'young' ? 'a reader of 10 to 14' : 'an adult reader'}. No jargon inside the explanation itself.`,
    'Also give, for each entry:',
    '- "term": the name a reader would look it up by, as the pages spell it, 1 to 4 words, lower case unless it is a proper noun.',
    '- "also": up to 3 other names the pages use for the same thing (so the page can underline them), [] if none. Never a plain part of the term ("pan" for "alder pan", "hearth" for "hearthstone"): those are everyday words.',
    '- "page": the number of the page where it first matters.',
    '- "picture": the number of a page WITH a picture whose description shows the thing clearly, or null. Only count it when the picture description names the thing or plainly includes it.',
    '- "look": when "picture" is set, a few words saying what the thing looks like in that picture, so it can be found and marked ("the cracked grey slab around the furnace pit"); else "".',
    known.length ? 'The index already has the entries listed under KNOWN: never write one of them again, even under another name.' : '',
    'Fewer is better than filler: [] is the right answer for a chapter with nothing obscure that matters.',
    'Reply with one JSON object only: { "entries": [ { "term": "", "also": [], "what": "", "how": "", "page": 1, "picture": null, "look": "" } ] }',
  ].filter(Boolean).join('\n');
  const user = [
    known.length ? `KNOWN: ${known.join('; ')}\n` : '',
    `CHAPTER ${n}, page by page:`,
    ...pages.map((page, index) => `\nPAGE ${index + 1}${page.picture ? ` (picture: ${page.picture})` : ' (no picture)'}:\n${page.text}`),
  ].join('\n');
  return { system, user };
}

// Keeps only well-formed entries that the pages really use, never one already in the index.
export function cleanIndex(raw, { pages = [], known = [] } = {}) {
  const seen = new Set(known.flatMap(item => String(item).split(' / ')).map(keyOf));
  const words = pages.map(page => String(page.text || '').toLowerCase());
  const all = words.join('\n');
  const said = term => { const key = String(term || '').toLowerCase().trim(); return key && all.includes(key); };
  const out = [];
  for (const one of Array.isArray(raw?.entries) ? raw.entries : []) {
    const term = text(one?.term, 48);
    const what = text(one?.what, 360), how = text(one?.how, 600);
    if (!term || !what || seen.has(keyOf(term))) continue;
    const also = (Array.isArray(one?.also) ? one.also : []).map(item => text(item, 48)).filter(item => item && !keyOf(term).replace(/ /g, '').includes(keyOf(item).replace(/ /g, '')) && !seen.has(keyOf(item))).slice(0, 3);
    // The term (or one of its other names) must be on the pages, or the reader could never find it.
    const used = [term, ...also].filter(said);
    if (!used.length) continue;
    let page = Number(one?.page);
    const first = words.findIndex(page => used.some(word => page.includes(word.toLowerCase())));
    if (!Number.isInteger(page) || page < 1 || page > pages.length || !used.some(word => words[page - 1].includes(word.toLowerCase()))) page = first + 1;
    let picture = Number(one?.picture);
    picture = Number.isInteger(picture) && picture >= 1 && picture <= pages.length && pages[picture - 1]?.picture ? picture : null;
    out.push({ term, also, what, how, page, picture, look: picture ? text(one?.look, 120) : '' });
    seen.add(keyOf(term));
    also.forEach(item => seen.add(keyOf(item)));
    if (out.length >= INDEX_PER_CHAPTER) break;
  }
  return out;
}

// The index entries of the chapters before n, as "term (also ...)", for the KNOWN list.
export const knownTerms = entries => entries.map(entry => [entry.term, ...(entry.also || [])].join(' / '));

export async function writeIndex({ pages, known = [], n, audience = 'adult', model = null }, { call }) {
  try {
    const asked = indexPrompt({ pages, known, n, audience });
    const reply = await call({ step: 'novel-index', ...asked, maxTokens: 3000, temperature: 0.2, reasoning: 'low', model });
    return { index: cleanIndex(reply.value, { pages, known }), cost: reply.cost || 0, span: reply.span };
  } catch (error) {
    return { index: [], cost: 0, error: String(error.message || error).slice(0, 200) };
  }
}

// The picture check's extra ask: where in the sheet each indexed thing is, so the page can mark it.
// pictured: the 0-based page index of each picture on the sheet, in reading order.
const QUARTERS = ['top left', 'top right', 'bottom left', 'bottom right'];
export function marksAsk(entries, pictured = []) {
  if (!entries.length) return '';
  const where = entry => { const k = entry.picture ? pictured.indexOf(entry.picture - 1) : -1; return k >= 0 ? `; expected in the ${QUARTERS[k] || 'one'} picture` : ''; };
  return [
    '"marks": the reader can look up some things in an index; for each of these that the picture shows, a box tight around it: { "term": "", "box": [x0, y0, x1, y1] }. Leave a thing out when it is not clearly in that picture. [] when none is.',
    `The things: ${entries.map(entry => `"${entry.term}" (${entry.look || entry.what}${where(entry)})`).join('; ')}.`,
  ].join('\n');
}
