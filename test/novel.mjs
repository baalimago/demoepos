// The writers' room: prompts carry the craft rules, a draft runs end to end on stand-in calls.
import assert from 'node:assert/strict';
import { biblePrompt, cleanBible, chapterPrompt, editorPrompt, splitChapter, writeDraft, CRAFT, audienceOf, memoryBrief, cleanMemory } from '../server/novel.mjs';

const bibleRaw = {
  title: 'The Weighing House', premise: 'An apothecary in a river town...', theme: 'Can a liar tell the truth that matters?',
  world: { setting: 'A river town under jungle.', rules: ['Magic trades heat.', 'No guns.', 'Spells cost warmth.', 'Bridges are tolled.'], home: [{ name: 'The Weighing House', what: 'An apothecary.', who: 'Ines and her apprentice.' }], public: 'The baron rules.', hidden: 'The baron is dying.' },
  cast: [{ name: 'Ines Var', age: 44, role: 'lead', look: 'A woman of forty-four...', voice: 'Short sentences.', life: 'Sells herbs.', want: 'Pay the debt.', need: 'Trust someone.', wound: 'Lost a child.', lie: 'Nobody can be trusted.', secret: 'She forged a licence.', gifts: 'Poisons.', flaws: 'Pride.', first: 'Weighing saffron for a cheating merchant.' }],
  bonds: [], people: [{ name: 'Oro', who: 'The ferryman.' }], truth: 'The steward did it.',
  causes: [1, 2, 3, 4].map(i => ({ fact: `Fact ${i}`, why: ['a', 'b', 'c', 'd', 'e'] })),
  threads: [{ name: 'The debt', kind: 'character', what: 'Ines owes money.', length: '30' }], parts: [{ title: 'Part one', what: 'The town.', chapters: 20 }],
  outline: [1, 2, 3].map(n => ({ n, pov: 'Ines Var', title: `Beat ${n}`, beat: 'Something.', reader_learns: 'A thing.', introduces: n === 1 ? ['Ines Var'] : [] })),
};
const bible = cleanBible(bibleRaw);
assert.equal(bible.outline[0].learns, 'A thing.');
assert.throws(() => cleanBible({ title: 'x' }), /series bible rejected/);

// The bible prompt starts in the ordinary world and is for adults by default.
const bp = biblePrompt({ choices: ['The age: medieval'], genre: 'mystery' });
assert.match(bp.system, /ADULT READERS/);
assert.match(bp.system, /Nobody is accused, framed, hunted or sent on a mission in chapter 1/);
assert.match(bp.system, /THE GENRE: Mystery/);
assert.equal(audienceOf('young'), 'young');
assert.equal(audienceOf('nonsense'), 'adult');
assert.match(biblePrompt({ audience: 'young' }).system, /YOUNGER READERS/);

// Chapter 1 opens in the ordinary day and carries every craft rule; no announcing the plot.
const cp = chapterPrompt(bible, { n: 1 });
for (const rule of CRAFT) assert.ok(cp.system.includes(rule));
assert.match(cp.system, /No announcing/);
assert.match(cp.system, /14\. Causality and inner consistency/);
assert.match(cp.user, /WHY-CHAINS/);
assert.match(bp.system, /Plot is causality \(E\. M\. Forster/);
assert.match(bp.system, /No idiot plot/);
assert.match(bp.system, /VERISIMILITUDE ABOVE ALL/);
assert.throws(() => cleanBible({ ...bibleRaw, causes: [] }), /why-chains/);
assert.match(cp.user, /Weighing saffron for a cheating merchant/);
assert.match(cp.user, /reader knows nothing/);
// The writers are not told how events were chosen (0.62.0 rule).
assert.doesNotMatch(cp.system + cp.user, /vot|d20|reader.? decided/i);
assert.match(editorPrompt(bible, 'prose', { n: 1 }).system, /Announced plot/);

// The title line is split from the prose, whatever decoration the model adds.
const split = splitChapter('## Chapter 1: The Scale\n\nShe weighed it twice.\n\n\n\n* * *\n\nThen again.');
assert.equal(split.title, 'The Scale');
assert.equal(split.prose, 'She weighed it twice.\n\n* * *\n\nThen again.');
assert.equal(split.words, 9);
// No title line (DeepSeek, 2026-12-15): the first paragraph stays prose, the title is left to titleFor.
const untitled = splitChapter('The morning came up grey and wet, and Nol woke with his arm bound tight to his ribs and the taste of charcoal in his mouth.\n\nBram came in.');
assert.equal(untitled.title, '');
assert.match(untitled.prose, /^The morning came up grey/);
assert.equal(splitChapter('The Mountain Turns Sour\n\nHe woke.').title, 'The Mountain Turns Sour');
assert.equal(splitChapter('Bad Tin.\n\nHe woke.').title, 'Bad Tin.');

// A whole draft on stand-in calls: bible, chapter, editor (asks for a revision), revision, keeper.
const long = words => Array.from({ length: words }, (_, i) => `word${i}`).join(' ');
const steps = [];
let revisions = 0;
const call = async ({ step }) => {
  steps.push(step);
  if (step === 'novel-bible') return { value: bibleRaw, cost: 0.1 };
  if (step === 'novel-audit') return { value: { problems: [{ where: 'chain 1', problem: 'why not go to the guard?', fix: 'the guard is her cousin' }] }, cost: 0.02 };
  if (step === 'novel-edit') return { value: { verdict: 'revise', strengths: ['voice'], notes: [{ quote: 'word1', problem: 'announced', fix: 'show it' }] }, cost: 0.01 };
  if (step === 'novel-revise') { revisions += 1; return { value: { changes: [{ note: 'announced', find: 'word1 word2 word3', replace: 'She noticed the scale tipped.' }, { note: 'not in the draft', find: 'no such passage anywhere', replace: 'x' }] }, cost: 0.02 }; }
  if (step === 'novel-keep') return { value: { chapters: [{ n: steps.filter(s => s === 'novel-keep').length, title: 'T', summary: 'S' }], people: [{ name: 'Ines Var', known: 'apothecary' }], places: [], open: ['who did it'], when: 'dusk' }, cost: 0.01 };
  throw new Error(step);
};
const callText = async () => {
  steps.push('novel-chapter');
  return { text: `First\n\n${long(2200)}`, cost: 0.05 };
};
const saved = [];
const draft = await writeDraft({ choices: ['x'], genre: 'mystery', chapters: 2 }, { call, callText, save: state => saved.push(state) });
assert.equal(draft.chapters.length, 2);
assert.equal(revisions, 2);
// The revision replaces only the flagged passage; a passage not in the draft is skipped.
assert.equal(draft.chapters[0].title, 'First');
assert.equal(draft.chapters[0].review.firstDraftWords, 2200);
assert.match(draft.chapters[0].prose, /^word0 She noticed the scale tipped\. word4/);
assert.deepEqual(draft.chapters[0].review.applied, ['announced']);
assert.deepEqual(draft.chapters[0].review.skipped, ['not in the draft']);
assert.equal(draft.memory.open[0], 'who did it');
assert.equal(draft.audit.rebuilt, true);
assert.equal(steps.filter(s => s === 'novel-bible').length, 2);
assert.ok(Math.abs(draft.cost - (0.1 + 0.02 + 0.1 + 2 * (0.05 + 0.01 + 0.02 + 0.01))) < 1e-9);
assert.ok(saved.length >= 5);
assert.match(memoryBrief(cleanMemory(draft.memory)), /Ines Var \(apothecary\)/);
// The second chapter hears what came before.
const second = chapterPrompt(bible, { n: 2, memory: draft.memory, previous: 'the last page' });
assert.match(second.user, /THE STORY SO FAR/);
assert.match(second.user, /the last page/);

console.log('novel: ok');
