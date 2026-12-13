// The lean pipeline (v2, Lorentz 2026-12-11: "a v2 that re-writes, keeping the important bits and
// removes the bloat", at most $0.50 a chapter). What the retrospective kept and why:
// - Checks that can fail something work; extra words in a brief do not. So the chain is short:
//   one course call, the level designer, the narrator (code validators), ONE editor that does
//   the work of the sceptical reader, the logic editor and the shot checker in a single read,
//   then paint -> look -> at most one targeted edit per panel.
// - The picture check costs more than the painting did (6-7 looks a chapter on the narrator's
//   model). Here it runs on a cheap vision model, looks only at a short must list, and a miss
//   is fixed by EDITING the failed picture (keep everything, change only the miss) instead of a
//   fresh repaint that reshuffles everything that was right.
// Pure prompt builders and cleaners; the engine does the calls.

import { config } from './config.mjs';

const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// Used for the course and the picture check when the story has not chosen a model for them on
// the desk. About a tenth of the narrator's price ($0.30 in / $2.50 out per million).
export const CHEAP_MODEL = 'google/gemini-3.5-flash-lite';
// Edits after a failed check, for the whole chapter, and at most one per panel.
export const LEAN_EDITS = 2;

// A story's own choice on the desk wins; otherwise PIPELINE from the environment, lean by default.
// 'v3' is the lean chain plus the studio pieces (server/studio.mjs); 'full' the old chain of checks.
export const PIPELINES = ['v3', 'lean', 'full'];
export const pipelineOf = story => (PIPELINES.includes(story?.pipeline) ? story.pipeline : config.pipeline);

// One call instead of planner + judge: sketch three courses, pick the most plausible.
export function coursePrompt(situation) {
  return {
    system: [
      'You plan one chapter of a community-voted comic before it is written. From the situation below, sketch 3 genuinely different courses the chapter could take, then pick the one that would most plausibly happen.',
      'Each course is 2 to 4 plain sentences: what happens, in order; what the people do about their problems using what they actually have and know; what it costs or changes. What the readers decided and the dice are fixed and happen in every course.',
      'The three courses are different KINDS of scene, not three versions of one escape, and each is the kind of scene the story\'s genre (given in the situation) is made of. A mystery chapter is about clues and people, a slice-of-life chapter about a day in a life, a romance about the two of them. Bring in a chase, a pursuer or a trip only if the situation already has one and it plainly continues.',
      'Pick the one that fits the genre best and that would most plausibly happen, like a practical adult who knows how the physical world works: the state of the world (hour, weather, place, supplies, each person\'s condition) decides. People do the obvious, sensible thing first; harm and rescue take as long as they really would; nothing happens only because the plot wants it. A course where little happens can be the right one.',
      'Reply with one JSON object only: { "courses": [ "...", "...", "..." ], "pick": 1, "why": "one sentence", "fixes": [ up to 2 short corrections the chosen course still needs, or empty ] }',
    ].join('\n'),
    user: situation,
  };
}

export function cleanCourse(raw) {
  const courses = (Array.isArray(raw?.courses) ? raw.courses : []).map(item => text(item?.summary ?? item, 700)).filter(Boolean).slice(0, 4);
  const pick = Number(raw?.pick);
  if (!courses.length) return null;
  const at = Number.isInteger(pick) && pick >= 1 && pick <= courses.length ? pick : 1;
  return { courses, pick: at, course: courses[at - 1], why: text(raw?.why, 300), fixes: (Array.isArray(raw?.fixes) ? raw.fixes : []).map(item => text(item, 240)).filter(Boolean).slice(0, 2) };
}

const MUST_RULE = 'Each panel\'s "must" list holds 1 to 3 items: only what would change what the panel MEANS if the painter left it out (who is there and who is hidden, the key action, a lasting state such as an injury, a dead light, something broken, shut away or carried). Not fine placement (which corner, which side, how far), not light, weather or small props, not expressions unless the moment is about them. Each item is one short statement a stranger could confirm at a glance from the picture alone. Where something true from earlier chapters would be easy to draw wrong (a dead lamp drawn lit, a hidden thing drawn in view, a lost item still worn), add it as an item ("Tally\'s eye light is dark", "the gnome is not visible"). One claim per item. When the caption or a line says a state is reached (walled in, trapped, buried, knocked down, broken), that end state is an item of its own, said as what the picture shows when it is done ("a waist-high wall of grey slush fills the shelter\'s open side"), never only the action on its way ("throwing a wave toward the entrance"); chapter 8 said "walled in" over a picture with the way out wide open.';

// One editor instead of three (sceptical reader, logic editor, shot checker). It fixes words in
// place and never sends the narrator back, so a chapter is written once.
export function editorPrompt({ before = '', state = '', marks = [], picks = [], script, panels }) {
  const asking = Boolean(script.questions?.length);
  return {
    system: [
      'You are the editor of a community-voted comic. You did not write this chapter and you are hard to please, but you change as little as you can. Read the three panels in order as a stranger who sees only the pictures, captions and spoken lines.',
      'Fix, in the fewest words:',
      '1. Logic: an action with no reason the page gives; someone ignoring what is plainly in front of them; luck or a convenience that makes a danger miss; a person or thing that changes place, holder or state between panels with nothing shown or said; something hidden shown openly; anything that contradicts what was true at the start.',
      '2. Danger: a danger close in one panel and missing in the next without the page saying where it went; a calm or idle reaction beside something that can hurt them, with no reason given.',
      '3. Place: the picture text and caption must put each person where STAGING puts them (the same area and roughly the same spot). Chapter 8 had the gnome "on the shelter bench" in the picture while STAGING put it 12 m east on the street. Rewrite the words to match STAGING, never the other way round.',
      '4. Camera: for panels with CAMERA FACTS (worked out from the floor plan in code, always true), any picture text or must item that shows what the camera cannot see, swaps left and right or near and far, puts the camera\'s own area "behind" the people, or needs the face of someone whose back is to the camera. Say how it looks from this camera instead.',
      asking
        ? '5. The vote: three questions about different things, each with three short one-sentence alternatives that could all plausibly happen next, are really different, and can each happen together with any alternative of the other questions. Rewrite only an alternative that fails this.'
        : '5. The vote: is there an obvious free way out a practical adult would take? Are the prices real and lasting? Rewrite only an option that fails this.',
      `6. ${MUST_RULE}`,
      'A panel\'s caption, lines and picture must tell the same moment. Never take out of the picture someone the caption or lines say is acting there: if the camera facts say they cannot be seen, rewrite the caption and lines too so they only say what the picture shows (chapter 7 kept "Trundle nudges her boot" in the caption of a picture with no Trundle).',
      'What the readers decided and the dice are fixed and must still happen. Never move anyone: STAGING is fixed. Keep speakers the same. Caption under 160 characters, each line under 120, picture under 500, each must item under 160.',
      'Reply with one JSON object only: { "panels": [ { "n": 1, "problems": [ "short" ], "caption": "rewritten or empty", "lines": [ { "speaker": "...", "text": "..." } ] or null, "picture": "rewritten or empty", "must": [ "..." ] } ], ' + (asking ? '"questions": [ { "n": 1, "options": [ "...", "...", "..." ] } ] or null' : '"options": [ { "label": "...", "detail": "..." } ] or null') + ' }. Always send "must" for every panel (the list as it should be). Leave caption, lines and picture empty or null where they hold up.',
    ].join('\n'),
    user: [
      before ? `THE CHAPTER BEFORE, IN SHORT: ${before}` : '',
      state ? `TRUE AT THE START OF THIS CHAPTER: ${state}` : '',
      marks.length ? `STILL TRUE FROM EARLIER CHAPTERS:\n${marks.map(mark => `- ${mark}`).join('\n')}` : '',
      picks.length ? `WHAT THE READERS DECIDED (fixed):\n${picks.map(pick => `- ${pick}`).join('\n')}` : '',
      `THE CHAPTER, "${script.title}":`,
      ...panels.map(panel => [
        `PANEL ${panel.n} (${panel.size} shot)`,
        panel.staging ? `STAGING (fixed): ${panel.staging}` : '',
        panel.facts?.length ? `CAMERA FACTS:\n${panel.facts.map(line => `- ${line}`).join('\n')}` : '',
        `picture: ${panel.picture}`,
        `caption: ${panel.caption || '(none)'}`,
        ...panel.lines.map(line => `${line.speaker}: ${line.text}`),
        `must:\n${panel.must.map(item => `- ${item}`).join('\n') || '- (none)'}`,
      ].filter(Boolean).join('\n')),
      asking
        ? `THE VOTE:\n${script.questions.map((ask, index) => `Question ${index + 1}, about ${ask.about}:\n${ask.options.map(option => `- ${option.label}`).join('\n')}`).join('\n')}`
        : script.options?.length ? `THE VOTE: ${script.dilemma}\n${script.options.map(option => `- ${option.label}: ${option.detail}`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n'),
  };
}

// Applies the editor's reply to the script in place. Returns the list of changes for the trace.
export function applyEdits(script, raw) {
  const fixes = [];
  for (const item of Array.isArray(raw?.panels) ? raw.panels : []) {
    const panel = script.panels[Number(item?.n) - 1];
    if (!panel) continue;
    const was = { caption: panel.caption, lines: panel.lines, picture: panel.picture, must: panel.must };
    const problems = (Array.isArray(item.problems) ? item.problems : []).map(line => text(line, 240)).filter(Boolean).slice(0, 6);
    const caption = text(item.caption, 200), picture = text(item.picture, 500);
    const must = Array.isArray(item.must) ? item.must.map(line => text(line, 160)).filter(Boolean).slice(0, 3) : null;
    const speakers = new Set(panel.lines.map(line => line.speaker));
    const lines = Array.isArray(item.lines) ? item.lines.map(line => ({ speaker: text(line?.speaker, 80), text: text(line?.text, 160) })).filter(line => line.text && speakers.has(line.speaker)) : null;
    if (problems.length && caption.length >= 10) panel.caption = caption;
    if (problems.length && picture.length >= 15) panel.picture = picture;
    if (problems.length && lines && lines.length === panel.lines.length) panel.lines = lines;
    if (must?.length) panel.must = must;
    else if (panel.must?.length > 3) panel.must = panel.must.slice(0, 3);
    const changed = Object.fromEntries(Object.keys(was).filter(key => JSON.stringify(was[key]) !== JSON.stringify(panel[key])).map(key => [key, { before: was[key], after: panel[key] }]));
    if (problems.length || Object.keys(changed).length) fixes.push({ panel: Number(item.n), problems, ...changed });
  }
  for (const panel of script.panels) if (panel.must?.length > 3) panel.must = panel.must.slice(0, 3);
  if (script.questions?.length && Array.isArray(raw?.questions)) {
    for (const item of raw.questions) {
      const ask = script.questions[Number(item?.n) - 1];
      const options = Array.isArray(item?.options) ? item.options.map(option => text(typeof option === 'string' ? option : option?.label, 140)).filter(Boolean) : [];
      if (!ask || options.length !== ask.options.length || new Set(options.map(option => option.toLowerCase())).size !== options.length) continue;
      const before = ask.options.map(option => option.label);
      if (before.join('|') === options.join('|')) continue;
      ask.options = options.map(label => ({ label }));
      fixes.push({ question: Number(item.n), options: { before, after: options } });
    }
  } else if (script.options?.length && Array.isArray(raw?.options)) {
    const options = raw.options.map(option => ({ label: text(option?.label, 90), detail: text(option?.detail, 240) })).filter(option => option.label && option.detail.length >= 25);
    if (options.length === script.options.length && new Set(options.map(option => option.label.toLowerCase())).size === options.length) {
      fixes.push({ options: { before: script.options, after: options } });
      script.options = options;
    }
  }
  return fixes;
}

// A failed check is fixed by editing the picture, not painting a new one: everything that was
// right stays right (a fresh repaint reshuffled the whole picture, Lorentz 2026-12-11 09:58).
export function editPrompt(story, picture, misses, { sheet = false, set = false } = {}) {
  return [
    `Edit the FIRST attached image, a finished comic panel. Art style: ${story.look}`,
    'Change ONLY what is needed to fix these points; keep the composition, the camera, the place, every person\'s position, pose and clothes, the light and the style exactly as they are:',
    ...misses.map(miss => `- ${miss}`),
    set ? 'The SECOND attached image is the set: this same place, empty, as it was designed. Where a point is about the place, make the place match the set.' : '',
    sheet ? `The ${set ? 'THIRD' : 'SECOND'} attached image is the cast sheet: use it only to keep the characters recognisable.` : '',
    `For reference, the panel shows: ${picture}`,
    'No text, letters, captions or speech bubbles in the picture.',
  ].filter(Boolean).join('\n');
}
