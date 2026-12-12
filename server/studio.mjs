// Pipeline v3, "the studio method" (Lorentz 2026-12-11: "we need the procedure of a professional
// movie making company... method and consistency first, story afterwards"). The research behind
// it is the doc "From vote to chapter" (https://claude.ai/artifact/5whrs7ktmn1R2AHqBmyufr). Every
// studio studied locks the world in reference artifacts, approves a cheap layout, and only then
// makes the expensive frame and checks it against those references. v3 adds to the lean chain
// the pieces studios have between the script and the paint, each one a picture or a yes/no check,
// never more words in a brief (more words did not help, 11 Dec audit):
// - Room plates (anime "art settings", webtoon 3D sets; CANVAS +21.6% background continuity):
//   each area of a floor plan is painted ONCE, empty, from its camera side, and every later panel
//   there is painted with that picture as a reference. Refreshed (by editing the old plate) when
//   a lasting change marks the area.
// - The continuity ledger (the script supervisor; SCORE: item tracking 0 -> 80-98): a short list
//   of lasting, visible facts (an injury, a lost or broken item, a dead light) kept across
//   chapters. Each panel gets the facts about whoever is in it, in the brief and as check items.
// - The lead sheet (US TV animation): whoever the caption names as there must be in the picture,
//   and is a check item.
// - The chief check (chief animation director / picture lock): one look at all panels of the
//   chapter together with the plates, for breaks BETWEEN panels; a break is fixed by an edit.
// Pure prompt builders and cleaners; the engine does the calls.

import { DIRS, viewOf, viewSides } from './level.mjs';

const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const OPPOSITE = { n: 's', s: 'n', e: 'w', w: 'e' };
const RIGHT_OF = { n: 'e', e: 's', s: 'w', w: 'n' };
const DIR_WORDS = { n: 'north', s: 'south', e: 'east', w: 'west' };

// Edits after a failed check, for the whole chapter (the panels' own checks and the chief check share it).
export const STUDIO_EDITS = 3;
// How many plates a story keeps (oldest dropped first).
export const PLATES_KEPT = 30;

// ---- room plates ------------------------------------------------------------------------------

// The camera side of the plate a panel is painted against: of the area's sides, the one nearest
// the way the camera faces.
export function plateSide(level, stage) {
  const area = stage?.camera?.area, facing = stage?.camera?.facing;
  if (!level || !area || !level.areas.some(one => one.id === area)) return null;
  const sides = viewSides(level, area);
  const [fx, fy] = DIRS[facing] || DIRS[sides[0]];
  return sides.reduce((best, side) => { const [x, y] = DIRS[side], [bx, by] = DIRS[best]; return x * fx + y * fy > bx * fx + by * fy ? side : best; }, sides[0]);
}

// The lasting changes that show in an area, as a short signature: a new mark means a new plate.
const marksIn = (level, area) => (level.marks || []).filter(mark => mark.area === area).map(mark => mark.what);
const hash = words => { let h = 2166136261; for (const ch of words) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; } return h.toString(36); };
export const plateBase = (level, area, side) => `${level.id}:${area}:${side}`;
export const plateKey = (level, area, side) => `${plateBase(level, area, side)}:${hash(marksIn(level, area).join('|'))}`;

// The empty stage a plate is painted from: the camera at the near end of the area, looking along its camera side.
export const plateStage = (area, side) => ({ camera: { area, spot: OPPOSITE[side], facing: side }, who: [] });

// What the plate shows, worked out from the plan the same way as a panel's staging.
// A thing that is the building the camera stands in (a "lighthouse tower" placed in the "Tower
// base" room) cannot be seen from inside it: its head noun is in the area's own name. Left out of
// the set's brief and its check (run C dropped the tower room's set twice for "no tower in view").
const selfThing = (thing, area) => area && new RegExp(`\\b${String(thing.name).toLowerCase().trim().split(/\s+/).at(-1).replace(/[^a-z0-9]/g, '')}\\b`).test(String(area.name).toLowerCase());
const seenThings = (level, areaId, things) => things.filter(thing => !((thing.area || level.things.find(one => one.name === thing.name)?.area) === areaId && selfThing(thing, level.areas.find(one => one.id === areaId))));

export function platePrompt(story, level, areaId, side, { planAt = 0, edit = false } = {}) {
  const area = level.areas.find(one => one.id === areaId);
  const view = viewOf(level, plateStage(areaId, side));
  const wide = (side === 'n' || side === 's' ? area.w : area.h) * level.cell, deep = (side === 'n' || side === 's' ? area.h : area.w) * level.cell;
  const sideWords = { [side]: 'far side', [RIGHT_OF[side]]: 'right-hand side', [RIGHT_OF[OPPOSITE[side]]]: 'left-hand side', [OPPOSITE[side]]: 'behind the camera' };
  const edges = area.edges ? Object.entries(area.edges).filter(([dir]) => dir !== OPPOSITE[side]).map(([dir, what]) => `- ${sideWords[dir]}: ${what}`) : [];
  const frame = one => `${one.depth}, ${one.side === 'centre' ? 'centre of the frame' : `${one.side} of the frame`}`;
  const marks = marksIn(level, areaId);
  view.things = seenThings(level, areaId, view.things).filter(thing => !marks.includes(thing.name));
  if (edit) {
    return [
      'Edit the FIRST attached image, the empty set of one place in a comic. Keep everything exactly as it is (walls, floor, doors, windows, colours, materials, light, camera, style) and add only these lasting changes, where they are:',
      ...marks.map(mark => `- ${mark}`),
      'Still no people, no animals, no text.',
    ].join('\n');
  }
  return [
    'A background plate for a comic: the empty set of one place, painted once so that every later panel there shows the same place. NO people, no animals, no moving vehicles, no text or lettering.',
    `STYLE: ${story.look}`,
    `PLACE: ${area.name} in ${level.name} (${area.kind === 'outside' ? 'outdoors' : 'indoors'}), about ${wide} m across and ${deep} m deep.${area.look ? ` ${area.look}` : ''}`,
    `CAMERA: at eye level at the ${DIR_WORDS[OPPOSITE[side]]} end, looking ${DIR_WORDS[side]}, a wide lens that takes in the whole place.`,
    ...(edges.length ? ['WHAT BOUNDS IT:', ...edges] : []),
    ...(view.exits.length || view.things.length ? ['WHAT IS WHERE (from the floor plan, binding):'] : []),
    ...view.exits.map(exit => `- ${exit.name} (${exit.kind}${exit.look ? `; ${exit.look}` : ''}): ${exit.wall ? `in the ${exit.wall}, ` : ''}${frame(exit)}`),
    ...view.things.map(thing => `- ${thing.name}${thing.note ? ` (${thing.note})` : ''}: ${frame(thing)}`),
    ...(marks.length ? ['LASTING CHANGES TO DRAW:', ...marks.map(mark => `- ${mark}`)] : []),
    planAt ? `Attached image number ${planAt} is the floor plan of this place seen from above, north up, with the camera marked: place every wall, door, window and fixed thing as it shows. Draw a painted scene, never the plan itself.` : '',
    'Add no door, window, stairs or opening that is not listed. Leave open floor in the middle and foreground, where people will stand later.',
  ].filter(Boolean).join('\n');
}

// What a set must show to be used: each door, window and fixed thing the camera sees, where the
// plan puts it, and nothing the plan does not have (Lorentz, 2026-12-12: "it's really important
// that the set is accurate").
export function plateChecks(level, areaId, side) {
  const view = viewOf(level, plateStage(areaId, side));
  const frame = one => `${one.side === 'centre' ? 'in the centre of the frame' : `on the ${one.side} of the frame`}, ${one.depth}`;
  const items = [
    ...view.exits.map(exit => `the ${exit.name} (${exit.kind}) is ${exit.wall ? `in the ${exit.wall}, ` : ''}${frame(exit)}`),
    ...seenThings(level, areaId, view.things).map(thing => `the ${thing.name} is ${frame(thing)}`),
    // A landmark seen from another area must also look right (run C's yard set drew the tall white tower as a shed).
    ...seenThings(level, areaId, view.things).map(thing => level.things.find(one => one.name === thing.name)).filter(thing => thing?.note && thing.area !== areaId).map(thing => `the ${thing.name} looks as described: ${thing.note}`),
  ];
  const kinds = view.exits.map(exit => exit.kind);
  const count = word => kinds.filter(kind => kind === word).length;
  items.push(`there are exactly ${count('door')} door(s) and ${count('window')} window(s) in view, no more`);
  items.push('there are no people or animals');
  return items.slice(0, 10);
}

export function plateCheckPrompt(items) {
  return {
    system: [
      'You check a background plate for a comic against its floor plan. Image 1 is the floor plan seen from above (north up; the black wedge is the camera and the way it looks). Image 2 is the painted set, seen from that camera at eye level.',
      'For each statement, say whether the painted set shows it. Judge positions as the camera sees them: left and right of the frame, near or far. Be strict: something on the wrong wall or the wrong side fails; something missing fails; an extra door or window fails the count.',
      'Reply with JSON only: { "results": [ { "n": 1, "shown": true or false, "why": "short, what the set shows" } ] }, one entry per statement, in order.',
    ].join('\n'),
    user: items.map((item, index) => `${index + 1}. ${item}`).join('\n'),
  };
}

export function cleanPlateCheck(raw, items) {
  const results = Array.isArray(raw?.results) ? raw.results : [];
  return items.map((item, index) => {
    const one = results.find(result => Number(result?.n) === index + 1) || results[index] || {};
    return { item, shown: one.shown === true, why: String(one.why || '').slice(0, 200) };
  });
}

// ---- the lead sheet: who the caption names is in the picture -----------------------------------

const firstName = name => String(name).trim().split(/\s+/)[0].toLowerCase();
const says = (words, name) => new RegExp(`\\b${firstName(name).replace(/[^a-z0-9]/g, '')}`, 'i').test(words);

// For each panel: anyone of the cast the caption names who stands where the camera sees them must
// be in the picture. Their name is added to the picture text when the writer left it out, and
// "<name> is in the picture" becomes a check item. Returns notes for the trace.
export function castLock(script, cast, level = null) {
  const notes = [];
  script.panels.forEach((panel, index) => {
    const seen = level && panel.stage?.camera ? (() => { try { return viewOf(level, panel.stage).seen.map(one => one.name); } catch { return null; } })() : null;
    const named = cast.filter(one => says(panel.caption || '', one.name));
    panel.cast = [];
    for (const one of named) {
      const placed = seen ? seen.some(name => firstName(name) === firstName(one.name)) : true;
      if (!placed) { notes.push({ panel: index + 1, name: one.name, kept: 'caption names them, but the camera cannot see them' }); continue; }
      if (!says(panel.picture, one.name)) { panel.picture = `${panel.picture} ${one.name} is in the picture too.`.slice(0, 600); notes.push({ panel: index + 1, name: one.name, added: 'to the picture text' }); }
      panel.cast.push(`${one.name.split(/\s+/)[0]} is in the picture`);
    }
    panel.cast = panel.cast.slice(0, 2);
  });
  return notes;
}

// ---- the continuity ledger ------------------------------------------------------------------

export function keeperPrompt({ ledger = [], state = '', marks = [], facts = [], script, n }) {
  return {
    system: [
      'You are the script supervisor of a daily comic: you keep its continuity ledger, so that no picture forgets what happened earlier. The ledger holds only LASTING, VISIBLE facts about the cast and their things that a painter could easily draw wrong in a later picture: an injury and where it is (which hand), clothes put on, taken off or ruined, an item lost, broken, carried or handed over, a light or screen dead, a hatch or door shut, someone hidden inside something. Not moods, plans, weather or where people stand.',
      'Each fact is one short statement a stranger could confirm at a glance from a picture of that subject, said as what the picture shows ("Marisol\'s lanyard is empty: the yellow charger is gone", "Trundle\'s cargo hatch is shut and latched"), never as history.',
      'From the ledger before this chapter and the chapter itself:',
      '1. For each panel, up to 3 ledger facts (copied word for word from the ledger before or after this chapter) that are true AT THAT MOMENT about someone or something in that picture. Never a fact about this panel alone (what someone does, which way they face, a light flashing now): only lasting ledger facts. None when nothing applies.',
      '2. The whole ledger after the chapter: keep what is still true, change what the chapter changed, add what it made true, drop what no longer holds. At most 12 facts. "since" is the chapter the fact became true; when you do not know, the current chapter.',
      'Where someone or something is INSIDE or ON something (in a shelter, in a hatch, under a table) and stays there, that is a ledger fact too: chapter 9 drew the gnome outside the bus shelter it was trapped in.',
      'Reply with one JSON object only: { "panels": [ { "n": 1, "true": [ "..." ] } ], "ledger": [ { "subject": "who or what", "fact": "...", "since": chapter number } ] }',
    ].join('\n'),
    user: [
      ledger.length ? `THE LEDGER BEFORE THIS CHAPTER:\n${ledger.map(item => `- ${item.subject}: ${item.fact} (since chapter ${item.since})`).join('\n')}` : 'THE LEDGER IS EMPTY: build it from what is true now.',
      state ? `TRUE AT THE START OF THIS CHAPTER: ${state}` : '',
      marks.length ? `LASTING CHANGES FROM EARLIER CHAPTERS:\n${marks.map(mark => `- ${mark}`).join('\n')}` : '',
      facts.length ? `FACTS SO FAR:\n${facts.map(fact => `- ${fact}`).join('\n')}` : '',
      `CHAPTER ${n}, "${script.title}":`,
      ...script.panels.map((panel, index) => [`PANEL ${index + 1}`, `picture: ${panel.picture}`, `caption: ${panel.caption || '(none)'}`, ...(panel.lines || []).map(line => `${line.speaker}: ${line.text}`)].join('\n')),
      script.consequences?.length ? `WHAT THIS CHAPTER CHANGED FOR GOOD:\n${script.consequences.map(item => `- ${item}`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n'),
  };
}

export function cleanKeeper(raw, panels, n, before = []) {
  const perPanel = panels.map(() => []);
  for (const item of Array.isArray(raw?.panels) ? raw.panels : []) {
    const at = Number(item?.n) - 1;
    if (!(at >= 0 && at < panels.length)) continue;
    perPanel[at] = (Array.isArray(item.true) ? item.true : []).map(line => text(line, 160)).filter(line => line.length > 8).slice(0, 3);
  }
  const ledger = (Array.isArray(raw?.ledger) ? raw.ledger : []).map(item => ({ subject: text(item?.subject, 60), fact: text(item?.fact, 160), since: Number.isInteger(Number(item?.since)) && Number(item.since) > 0 ? Number(item.since) : n })).filter(item => item.subject && item.fact.length > 8).slice(0, 12);
  // Only lasting facts reach the painter and the check: a panel fact must be a ledger fact
  // (chapter 9's keeper sent "the plow's beacons are flashing" as "still true").
  const known = [...ledger, ...before].map(item => item.fact.toLowerCase());
  const lasting = line => { const low = line.toLowerCase(); return known.some(fact => fact.includes(low) || low.includes(fact)); };
  return { perPanel: perPanel.map(items => items.filter(lasting)), ledger };
}

// What the picture check verifies in v3: the must list, the lead sheet, and the ledger facts that
// are not already said by a must item.
export function studioChecks(panel) {
  const must = (panel.must || []).slice(0, 3);
  const low = must.map(item => item.toLowerCase());
  const extra = [...(panel.cast || []), ...(panel.continuity || [])].filter(item => !low.some(m => m.includes(item.toLowerCase()) || item.toLowerCase().includes(m)));
  return [...must, ...extra].slice(0, 7);
}

// ---- the chief check ----------------------------------------------------------------------

export function chiefPrompt({ script, plates = [], ledger = [] }) {
  return {
    system: [
      'You are the chief animation director of a comic. You see every panel of one chapter together, after each passed its own check, plus the SET pictures: the empty places as they were designed, which every panel in that place must match.',
      'Find only breaks a reader would notice BETWEEN pictures:',
      '- a place drawn differently from its set picture or from another panel of the same place (wall colour and material, doors and windows, fixtures, signs);',
      '- a character changing between panels (face, hair, clothes, colours, size, a held item that vanishes or appears with no reason);',
      '- a lasting fact from the list drawn wrong;',
      '- a picture that plainly contradicts its own caption.',
      'A moving camera, a closer framing, light and small details nobody would notice are NOT breaks. When in doubt, it is not a break.',
      'Say each break as what is wrong and how it should look, in one short sentence. Reply with one JSON object only: { "panels": [ { "n": 1, "breaks": [ "..." ] } ] }, listing every panel, with an empty list where nothing breaks.',
    ].join('\n'),
    user: [
      `THE CHAPTER, "${script.title}". The pictures come in this order: ${[...plates.map(plate => `the set of ${plate.what}`), ...script.panels.map((_, index) => `panel ${index + 1}`)].join(', ')}.`,
      ...script.panels.map((panel, index) => `PANEL ${index + 1}${panel.place ? ` (in ${panel.place})` : ''}: ${panel.picture}\ncaption: ${panel.caption || '(none)'}`),
      ledger.length ? `LASTING FACTS:\n${ledger.map(item => `- ${item.subject}: ${item.fact}`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n'),
  };
}

export function cleanChief(raw, count) {
  const breaks = Array.from({ length: count }, () => []);
  for (const item of Array.isArray(raw?.panels) ? raw.panels : []) {
    const at = Number(item?.n) - 1;
    if (at >= 0 && at < count) breaks[at] = (Array.isArray(item.breaks) ? item.breaks : []).map(line => text(line, 200)).filter(line => line.length > 8).slice(0, 3);
  }
  return breaks;
}
