// Genres (Lorentz 2026-12-13: every story so far was "a few main characters going from point A
// to point B", chased by an unknown foe; he wants detective stories, hero's journeys, action,
// anime epics, or something as simple as a writer and his dog). The cause was structural: the
// founding vote, the world-builder and the narrator only knew one kind of story, an adventure
// with an objective, an opposition and a danger rulebook. A genre is now a first-class choice,
// and its playbook says what a chapter of that kind of story is made of. Every prompt that
// shapes the plot (world-builder, course, narrator, editor) reads the playbook.

const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// `engine`: what keeps the story going. `goal`: how the world-builder words the objective.
// `trouble`: what the opposition is. `scenes`: kinds of chapter to rotate through. `peak`: what a
// big chapter is. `vote`: what readers' questions are usually about. `avoid`: what this genre is
// not. `danger`: whether bodily danger is a normal part of it (the danger rules of the narrator
// apply in full) or rare.
export const GENRES = {
  mystery: {
    label: 'Mystery', detail: 'A case to crack: clues, suspects, lies, and a reveal you could have guessed.',
    engine: 'A question the reader wants answered (who did it, how, why). Each chapter the heroes learn something true, something false, or something that changes what an earlier clue meant. Fair play: every clue the solution needs is shown on the page before the reveal.',
    goal: 'the question to be answered, e.g. "Find out who drowned the lighthouse keeper, and prove it."',
    trouble: 'the culprit hiding the truth, witnesses who lie for their own reasons, and the heroes\' own wrong guesses. Not a monster and not a hunter.',
    scenes: ['examining the scene', 'questioning a witness', 'searching someone\'s room or papers', 'a suspect\'s alibi tested', 'piecing it together over a meal or a map', 'a lie caught out', 'a quiet talk that reveals a motive', 'confronting a suspect'],
    peak: 'a revelation: a suspect is cleared or caught, a key clue is understood, a confession, an accusation in front of everyone',
    vote: 'whom to question next and how hard to press, which lead to follow, what a hero makes of a clue, whether a suspect tells the truth, what a witness lets slip',
    avoid: 'No chase across country, no being hunted, no journey from A to B. The case happens in one community (a village, a ship, a manor, a district) whose people the reader gets to know. Violence is rare and is a clue when it happens.',
    danger: false,
  },
  quest: {
    label: 'Fantasy quest', detail: 'An ordinary someone is called to something bigger: mentors, trials, growth, a world to save.',
    engine: 'The hero\'s journey: someone ordinary leaves home, meets mentors, allies and tests, and becomes someone else. Each chapter is a stop with its own people and its own small problem, and the hero is changed a little by it.',
    goal: 'what the hero is called to do, e.g. "Carry the last seed of the old forest to the mountain where it can be planted."',
    trouble: 'a dark power far off whose reach is felt, and closer up the trials of the road: a guardian, a riddle, a temptation, the hero\'s own doubt',
    scenes: ['the call and the refusal', 'meeting a mentor', 'a lesson or training', 'a town with its own trouble', 'a test of character', 'a new ally won over', 'a night by the fire with stories', 'a guardian at a threshold', 'a loss that makes the hero grow'],
    peak: 'a trial passed or failed at a threshold, a mentor lost, the hero choosing to be braver than before',
    vote: 'whom the hero trusts, what they give up or keep, which lesson they take, how they treat a stranger, what the world shows them next',
    avoid: 'Not one long chase. Travel happens between chapters in a line of caption; each chapter is a place with its own people, not a corridor of pursuit.',
    danger: true,
  },
  action: {
    label: 'Action thriller', detail: 'A ticking clock, stunts, set pieces and showdowns, like a blockbuster.',
    engine: 'A clear mission against a clock. Plans, gear and skills meet set pieces that go wrong in spectacular, physical ways. Between set pieces: planning, recovering, and the banter of a team.',
    goal: 'a mission with a deadline, e.g. "Stop the hijacked train before it reaches the capital at dawn."',
    trouble: 'a capable villain with a plan of their own, and their crew',
    scenes: ['briefing and plan', 'gearing up', 'infiltration', 'a set piece that goes wrong', 'a stand-off', 'patching up and regrouping', 'the villain\'s move', 'a showdown'],
    peak: 'a set piece: a fight, a stunt, a race, an explosion, a stand-off that breaks',
    vote: 'which part of the plan goes wrong, who takes the risky job, what the villain does next, which gadget gets used',
    avoid: 'Not aimless flight: the heroes go after something, they are not only running away.',
    danger: true,
  },
  anime: {
    label: 'Anime epic', detail: 'Rivals, training arcs, special techniques, friendship and ever bigger battles.',
    engine: 'Shonen-style: a hero with a big dream and a special power that grows through training, rivals who push them, friends who fight beside them, and escalating matches or battles with clear rules. Big emotions said out loud.',
    goal: 'a dream to reach, e.g. "Win the Spring Tournament and earn the right to train under the last Storm Master."',
    trouble: 'a rival who is better for now, a tournament or rank system with stakes, and a bigger threat that looms behind it',
    scenes: ['training with a master', 'a sparring match with a rival', 'learning a new technique', 'a match in a tournament', 'a quiet moment of friendship', 'a flashback that explains a rival', 'a power-up at the edge of defeat', 'ranking or exam day'],
    peak: 'a match or battle with named techniques, a power awakening, a rival acknowledged',
    vote: 'which technique to train, who to spar with, how a match turns, what a rival says, which friend shows up',
    avoid: 'Not a quiet trek. Fights happen in arenas, dojos, schoolyards and named battlegrounds with rules, not as flight from a faceless mob.',
    danger: true,
  },
  life: {
    label: 'Slice of life', detail: 'Ordinary life told warmly: a home, a dog, a job, a family, the years going by.',
    engine: 'Small true moments in a life that adds up to something big. Chapters can jump days, months or years. Humour, warmth and the occasional real sorrow. The stakes are personal: a relationship, a career, a home, a pet, a habit, growing up or growing old.',
    goal: 'a life wish, not a mission, e.g. "Make a home for the dog nobody wanted, while finishing the novel before the money runs out."',
    trouble: 'ordinary life: money, time, other people\'s expectations, one\'s own habits, illness and age. There is no villain.',
    scenes: ['a morning routine gone wrong', 'a visit from family', 'work trouble', 'a small disaster at home', 'a walk with the dog', 'a holiday or birthday', 'a quiet evening talk', 'good news', 'bad news', 'a year later'],
    peak: 'a moment that changes a life: a proposal, a birth, a loss, a job won or lost, a pet\'s last day',
    vote: 'what someone says, what the dog does, how a day goes, whether a decision is made, how much time passes',
    avoid: 'No villain, no chase, no monster, no mission and no journey. Nobody is in physical danger unless ordinary life puts them there (an illness, an accident). The places are the same few, lived in: a flat, a street, a park, a workplace.',
    danger: false,
  },
  romance: {
    label: 'Romance', detail: 'Two people, a spark, everything in the way, and the slow road to each other.',
    engine: 'Two people drawn together and kept apart. Each chapter moves them closer or further: a meeting, a misunderstanding, a moment of honesty, jealousy, a grand gesture. The world around them (friends, family, work) pushes and pulls.',
    goal: 'what the two want, e.g. "Save the failing bookshop she inherited, without falling for the developer who wants to buy it."',
    trouble: 'circumstance, pride, a secret, a rival, family, and what each of them is afraid of',
    scenes: ['a meet-cute', 'forced to work together', 'a date that goes wrong', 'a friend\'s advice', 'a secret almost told', 'jealousy', 'an honest talk at night', 'a grand gesture', 'a fight and making up'],
    peak: 'a confession, a first kiss, a breakup, a secret revealed, a choice between love and something else',
    vote: 'what someone says or leaves unsaid, who notices what, how a date goes, whether someone shows up',
    avoid: 'No chase, no monster, no quest. Physical danger is rare; the danger is to the heart.',
    danger: false,
  },
  comedy: {
    label: 'Comedy', detail: 'Everyday chaos: schemes that backfire, misunderstandings, a cast of oddballs.',
    engine: 'A situation that keeps escalating because people make it worse. Each chapter a scheme, a lie or a misunderstanding snowballs, and the cost lands in a funny but real way. Running gags pay off.',
    goal: 'a small goal with big consequences, e.g. "Pass the restaurant inspection on Friday, though the chef is a raccoon in a hat."',
    trouble: 'a pompous rival, a strict boss or neighbour, and the heroes\' own bad ideas',
    scenes: ['a scheme hatched', 'the scheme goes wrong', 'a cover-up', 'a misunderstanding', 'an awkward dinner', 'the rival gloats', 'a running gag returns', 'everything collapses at once'],
    peak: 'the moment everything collapses in public, or the scheme works for the wrong reason',
    vote: 'which bad idea wins, who gets the blame, what the oddball does, how the lie grows',
    avoid: 'No real menace, no chase for life and limb, no grim quest. Nobody gets seriously hurt.',
    danger: false,
  },
  horror: {
    label: 'Horror', detail: 'Dread that builds slowly: something is wrong in this place, and it is getting worse.',
    engine: 'A slow build of dread in one place the heroes cannot easily leave or will not. Each chapter one more wrong thing, one more rule of the horror learned, one fewer safe place. Show less than you could.',
    goal: 'survive and understand, e.g. "Find out what the new house wants before the family\'s youngest stops talking for good."',
    trouble: 'a presence with rules of its own, and the people who do not believe the heroes',
    scenes: ['something small is wrong', 'an explanation that does not hold', 'a night alone', 'research into the past', 'a warning ignored', 'a rule of the horror learned', 'a safe place lost', 'a face-to-face moment'],
    peak: 'the horror seen clearly for the first time, a rule broken, someone taken',
    vote: 'where someone goes alone, what they believe, what the presence does, whether a warning is heeded',
    avoid: 'Not a chase across country: horror stays in one place and gets worse there.',
    danger: true,
  },
};
export const GENRE_IDS = Object.keys(GENRES);
export const genreOf = story => GENRES[story?.genre] ? story.genre : null;

// The founding question. Fixed, because code reads each option's playbook by its `genre` id.
export const GENRE_QUESTION = {
  id: 'genre', title: 'The genre', prompt: 'What kind of story is it?',
  options: GENRE_IDS.map(id => ({ label: GENRES[id].label, detail: GENRES[id].detail, genre: id })),
};

// For the world-builder: the genre leads, the other choices are read in its light.
export function genreForBuilder(id) {
  const g = GENRES[id];
  if (!g) return '';
  return [
    `THE GENRE IS ${g.label.toUpperCase()}, AND IT LEADS. ${g.engine}`,
    `Every other choice is read in the light of the genre: a "tyrant" in a slice-of-life story is a landlord or a boss, a "frontier" in a romance is a new town, "the world itself" in a mystery is a closed community that keeps its secrets.`,
    `- The objective is ${g.goal}`,
    `- What stands in the way: ${g.trouble.replace(/\.$/, '')}.`,
    `- ${g.avoid}`,
    'Give the story a home ground: the few places where most chapters happen (a street, a school, a precinct, a ship, a village), with people who live there and come back. Do not build the story as a trip from one place to another unless the genre is a quest.',
  ].join('\n');
}

// For the narrator and the course: what a chapter of this kind of story is made of.
export function genreBrief(story, recentKinds = []) {
  const g = GENRES[genreOf(story)];
  if (!g) return [
    'WHAT KIND OF STORY THIS IS: follow the world, the cast and the objective. Not every story is a chase or a journey: let chapters be about the people and the places they live and work in, and bring in a pursuer, a monster or a trip only if the story already has one and this chapter needs it.',
    recentKinds.length ? `THE LAST CHAPTERS WERE: ${recentKinds.join('; ')}. Make this one a different kind of scene.` : '',
  ].filter(Boolean).join('\n');
  return [
    `THE GENRE: ${g.label.toUpperCase()}. Write this chapter as a chapter of that kind of story.`,
    `- What drives it: ${g.engine}`,
    `- What stands in the way: ${g.trouble.replace(/\.$/, '')}.`,
    `- Kinds of chapter this genre is made of (pick one, or another of the same family): ${g.scenes.join('; ')}.`,
    recentKinds.length ? `- The last chapters were: ${recentKinds.join('; ')}. Make this one a different kind from the last one.` : '',
    `- A big ("peak") chapter in this genre is ${g.peak}.`,
    `- What the questions at the end of a chapter are usually about: ${g.vote}.`,
    `- ${g.avoid}`,
    g.danger ? '' : '- Bodily danger is not what this story is about. Do not invent a threat, a pursuer or an escape to make a chapter exciting; tension comes from people, secrets, feelings and choices.',
  ].filter(Boolean).join('\n');
}

export const cleanKind = raw => text(raw, 60);
