// Genres: the founding question, the world-builder brief and the narrator's playbook.
import assert from 'node:assert/strict';
import { QUESTIONS, builderPrompt, freshQuestions } from '../server/genesis.mjs';
import { GENRES, GENRE_IDS, genreBrief, genreForBuilder } from '../server/genres.mjs';

const genre = QUESTIONS[0];
assert.equal(genre.id, 'genre');
assert.deepEqual(genre.options.map(option => option.genre), GENRE_IDS);
for (const id of GENRE_IDS) for (const key of ['label', 'detail', 'engine', 'goal', 'trouble', 'peak', 'vote', 'avoid']) assert.ok(GENRES[id][key], `${id}.${key}`);

// Fresh options never replace the genre question: code reads its playbook ids.
const fresh = freshQuestions({ questions: { genre: [{ label: 'Western', detail: 'Cowboys.' }, { label: 'Space', detail: 'Rockets.' }, { label: 'Pirates', detail: 'Ships.' }] } });
assert.equal(fresh.questions[0], genre);

// The world-builder hears the genre and that it leads.
const life = { id: 'genre', title: 'The genre', prompt: '?', ...genre.options.find(option => option.genre === 'life') };
const { system } = builderPrompt([life, { id: 'era', title: 'The age', prompt: '?', label: 'Here and now', detail: 'Today.' }]);
assert.match(system, /THE GENRE IS SLICE OF LIFE, AND IT LEADS/);
assert.match(system, /There is no villain/);
assert.doesNotMatch(system, /adventure comic/);
assert.equal(builderPrompt([{ id: 'era', title: 'The age', prompt: '?', label: 'x', detail: 'y' }]).system.includes('AND IT LEADS'), false);
assert.equal(genreForBuilder('nope'), '');

// The narrator's playbook names the genre, the last kinds of chapter, and keeps danger out of the quiet genres.
const brief = genreBrief({ genre: 'mystery' }, ['questioning a witness']);
assert.match(brief, /THE GENRE: MYSTERY/);
assert.match(brief, /The last chapters were: questioning a witness/);
assert.match(brief, /Do not invent a threat/);
assert.doesNotMatch(genreBrief({ genre: 'action' }), /Do not invent a threat/);
assert.match(genreBrief({}), /Not every story is a chase or a journey/);
console.log('genres: ok');
