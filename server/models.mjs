// Which model does which job. Every job (role) has a default from the environment, and a story
// may choose its own on the director's desk (story.models), used from the very next call.
// Also OpenRouter's catalogue: what can be chosen, what it costs, and what an image model
// accepts, so the painter is only sent parameters its model takes.
import { config } from './config.mjs';

// kind: which part of the catalogue the role chooses from. follows: the role whose model is
// used when neither the story nor the environment names one for this role.
// standard: the model a role uses when neither the story nor the environment names one, before it
// would follow another role.
//
// Which job gets which strength (Lorentz 2026-12-14, the model-per-task investigation): the jobs
// that write the story stay on the strong model; jobs whose mistakes code already catches (the
// floor plan) or that only re-cut text already written (the page cut) take a mid-price model; and
// the checkers that read the work stay strong, because a weak checker waved mistakes through
// (flash-lite called 96 of 106 benchmark pictures clean, and gave one chapter "keep" twice and
// "revise" once). A checker writes little, so a strong one costs only a few cents.
// Tried live on 2026-12-14 (0.76.0): google/gemini-3.8-flash as the page cut answered with the
// field names of the JSON shape instead of pages (37 tokens), twice, and chapter 2 of The Cold Tin
// could not be written. So no job defaults to a mid-price model until it passes on real chapters;
// the desk can still choose one per job.
export const ROLES = [
  { id: 'text', kind: 'text', label: 'Narrator', does: 'Writes each chapter. Also builds the world and the cast when a story is founded.' },
  { id: 'plan', kind: 'text', label: 'Planner', does: 'Sketches three courses a chapter could take.', follows: 'text' },
  { id: 'level', kind: 'text', label: 'Level designer', does: 'Draws the floor plan of the place a chapter happens in: rooms, doors, windows and where everyone stands. Its plans are checked in code.', follows: 'text' },
  { id: 'edit', kind: 'text', label: 'Editor', does: 'Reads a prose chapter as a stranger and asks for fixes. A checker: keep it strong.', follows: 'text' },
  { id: 'cut', kind: 'text', label: 'Page cut', does: 'Cuts a written prose chapter into its pages and pictures and writes the poll.', follows: 'text' },
  { id: 'cutcheck', kind: 'text', label: 'Cut checker', does: 'Compares the pages with the prose (time order, who comes and goes, who is in each picture) and fixes a page that breaks it. A checker: keep it strong.', follows: 'text' },
  { id: 'judge', kind: 'text', label: 'Judge of realism', does: 'Picks the most plausible course. A cheap model will do.', follows: 'text' },
  { id: 'check', kind: 'text', label: 'Sceptical reader', does: 'Tries to break the chapter\'s vote before readers see it.', follows: 'text' },
  { id: 'vision', kind: 'vision', label: 'Picture check', does: 'Looks at every painted picture: faces for the lettering, anatomy, who is who.', follows: 'text', standard: 'google/gemini-4-neon' },
  { id: 'image', kind: 'image', label: 'Painter', does: 'Paints the cast sheets and every panel.' },
  { id: 'music', kind: 'music', label: 'Composer', does: 'Makes the theme loop, only when asked from the desk.' },
];
const ROLE = Object.fromEntries(ROLES.map(role => [role.id, role]));
// The ledger step of a chat call decides its role; everything else is the narrator's model.
const STEP_ROLE = { plan: 'plan', level: 'level', judge: 'judge', check: 'check', shot: 'check', logic: 'check', look: 'vision', 'novel-edit': 'edit', 'novel-adapt': 'cut', 'novel-cutcheck': 'cutcheck' };
export const roleOfStep = step => STEP_ROLE[step] || 'text';

const fromEnv = role => ({ text: config.textModel, judge: config.judgeModelOwn, vision: config.visionModelOwn, image: config.imageModel, music: config.musicModel }[role] || '');

// The engine tells us where the running story keeps its choices.
let chooser = () => null;
export function setChooser(fn) { chooser = fn; }
const chosen = () => { try { return chooser() || {}; } catch { return {}; } };

// { id, from }: from is 'story' (chosen on the desk), 'default' (environment) or the role it follows.
export function modelOf(role, choices = chosen()) {
  const own = cleanId(choices[role]);
  if (own) return { id: own, from: 'story' };
  const env = fromEnv(role) || ROLE[role]?.standard;
  if (env) return { id: env, from: 'default' };
  const parent = ROLE[role]?.follows;
  return parent ? { id: modelOf(parent, choices).id, from: parent } : { id: '', from: 'default' };
}
export const pick = role => modelOf(role).id;
export const painterQuality = () => { const q = chosen().imageQuality; return QUALITIES.includes(q) ? q : config.imageQuality; };
export const QUALITIES = ['low', 'medium', 'high'];

export function cleanId(raw) {
  const id = String(raw ?? '').trim();
  return /^[a-z0-9][\w.-]*\/[\w.:-]+$/i.test(id) && id.length <= 120 ? id : '';
}

// ---- OpenRouter's catalogue --------------------------------------------------------------

let cache = null, loading = null;
const HOUR = 3_600_000;

async function getJson(path) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(config.openrouterBase + path, { headers: config.openrouterKey ? { authorization: `Bearer ${config.openrouterKey}` } : {}, signal: controller.signal });
    if (!response.ok) throw new Error(`OpenRouter ${path}: ${response.status}`);
    return await response.json();
  } finally { clearTimeout(timer); }
}

const perMillion = value => { const n = Number(value); return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6 * 1000) / 1000 : null; };
const list = value => (Array.isArray(value) ? value.map(String) : []);

// supported_parameters comes as an object keyed by parameter (an absent key means unsupported);
// a plain list of names is read too.
function paramsOf(raw) {
  if (Array.isArray(raw)) return Object.fromEntries(raw.map(name => [String(name), {}]));
  return raw && typeof raw === 'object' ? raw : {};
}
function maxOf(descriptor) {
  if (descriptor == null) return 0;
  const max = Number(descriptor.max ?? descriptor.maximum ?? descriptor.range?.max ?? (Array.isArray(descriptor.range) ? descriptor.range[1] : undefined));
  return Number.isFinite(max) ? max : 16;
}
const valuesOf = descriptor => list(descriptor?.values ?? descriptor?.enum ?? descriptor?.options);

export function shapeCatalogue(models, images) {
  const text = [], vision = [], music = [];
  for (const model of Array.isArray(models?.data) ? models.data : []) {
    const id = cleanId(model?.id);
    if (!id) continue;
    const input = list(model.architecture?.input_modalities), output = list(model.architecture?.output_modalities);
    const entry = { id, name: String(model.name || id).slice(0, 80), inUsd: perMillion(model.pricing?.prompt), outUsd: perMillion(model.pricing?.completion) };
    if (output.includes('audio')) music.push(entry);
    if (!output.includes('text') || output.includes('image') || output.includes('audio')) continue;
    text.push(entry);
    if (input.includes('image')) vision.push(entry);
  }
  const image = [];
  for (const model of Array.isArray(images?.data) ? images.data : []) {
    const id = cleanId(model?.id);
    if (!id) continue;
    const params = paramsOf(model.supported_parameters);
    image.push({
      id, name: String(model.name || id).slice(0, 80), params: Object.keys(params),
      references: 'input_references' in params ? maxOf(params.input_references) : 0,
      ratios: valuesOf(params.aspect_ratio), formats: valuesOf(params.output_format), qualities: valuesOf(params.quality),
    });
  }
  const byId = (a, b) => a.id.localeCompare(b.id);
  return { at: Date.now(), text: text.sort(byId), vision: vision.sort(byId), image: image.sort(byId), music: music.sort(byId) };
}

// The catalogue, at most an hour old. Null when OpenRouter cannot be reached: then any
// well-formed model id is accepted and the painter is sent what it always was.
export async function catalogue(force = false) {
  if (cache && !force && Date.now() - cache.at < HOUR) return cache;
  if (!loading) {
    loading = Promise.all([getJson('/models'), getJson('/images/models')])
      .then(([models, images]) => {
        const next = shapeCatalogue(models, images);
        if (next.text.length || next.image.length) cache = next;
        return cache;
      })
      .catch(() => cache)
      .finally(() => { loading = null; });
  }
  return loading;
}

// What the painter's model accepts, or null when unknown.
export async function painterAbilities(id = pick('image')) {
  const known = await catalogue();
  return known?.image.find(model => model.id === id) || null;
}

// Checks the director's choices against the catalogue. Returns the cleaned choices; throws
// a message for the desk when a model does not exist or cannot do the job.
export function checkChoices(raw, known) {
  const out = {};
  for (const role of ROLES) {
    const value = raw?.[role.id];
    if (value == null || String(value).trim() === '') continue; // empty: back to the default
    const id = cleanId(value);
    if (!id) throw new Error(`"${String(value).slice(0, 60)}" is not a model id. It looks like maker/model, for example google/gemini-4-neon.`);
    const options = known?.[role.kind];
    if (options?.length && !options.some(model => model.id === id)) {
      const elsewhere = ['text', 'image', 'music'].find(kind => known[kind]?.some(model => model.id === id));
      throw new Error(elsewhere
        ? `${id} cannot be the ${role.label.toLowerCase()}: ${role.kind === 'vision' ? 'it does not read pictures' : role.kind === 'image' ? 'it does not paint pictures' : role.kind === 'music' ? 'it does not make audio' : 'it does not write text'}.`
        : `OpenRouter has no model called ${id}.`);
    }
    out[role.id] = id;
  }
  if (QUALITIES.includes(raw?.imageQuality)) out.imageQuality = raw.imageQuality;
  return out;
}
