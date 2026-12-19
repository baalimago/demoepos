// The welcome page (/welcome): what demoepos is and how it works. Seen once on a first visit
// (index.html sends a reader here when nothing says they have been before), and always
// reachable from "What is this?" on the story page.
try { localStorage.setItem('welcomed', '1'); } catch {}

const $ = id => document.getElementById(id);
const pace = minutes => {
  if (!minutes) return '';
  if (minutes >= 1440 && minutes % 1440 === 0) return minutes === 1440 ? 'a new chapter every day' : `a new chapter every ${minutes / 1440} days`;
  if (minutes >= 60 && minutes % 60 === 0) return minutes === 60 ? 'a new chapter every hour' : `a new chapter every ${minutes / 60} hours`;
  return `a new chapter every ${minutes} minutes`;
};
const pictureOf = chapter => chapter?.panels?.find(panel => panel.image?.src)?.image || null;

async function fill() {
  const view = await fetch('/api/story', { headers: { accept: 'application/json' } }).then(r => (r.ok ? r.json() : null)).catch(() => null);
  const story = view?.story;
  if (!story?.title) return;
  const chapters = view.chapters || [];
  $('now-title').textContent = story.title;
  const count = chapters.length;
  $('now-facts').textContent = [count ? `${count} chapter${count === 1 ? '' : 's'} so far` : 'The first chapter is being written', pace(story.pollMinutes)].filter(Boolean).join(' · ');
  const about = story.tagline || story.concept || story.backstory || '';
  $('now-concept').textContent = about;
  $('now-concept').hidden = !about;

  const first = pictureOf(chapters[0]);
  const latest = [...chapters].reverse().find(pictureOf);
  const shown = latest ? pictureOf(latest) : null;
  if (shown) {
    $('now-img').src = shown.src;
    if (shown.srcset) { $('now-img').srcset = shown.srcset; $('now-img').sizes = '(max-width: 800px) 100vw, 760px'; }
    $('now-img').alt = `A picture from chapter ${latest.n}, ${latest.title}`;
    $('now-caption').textContent = `From chapter ${latest.n}, “${latest.title}”`;
    $('now-figure').hidden = false;
  }
  if (first) $('opening').style.setProperty('--still', `url("${first.src}")`);

  const question = view.ballot?.questions?.[0]?.title;
  if (question) { $('now-question').querySelector('span').textContent = question; $('now-question').hidden = false; }

  // A returning reader goes back to where they stopped; the story page does that by itself.
  let returning = false;
  try { returning = Boolean(localStorage.getItem(`place:${story.key}`)); } catch {}
  if (returning) $('now-begin').textContent = 'Continue where you stopped';
  $('now').hidden = false;
}
fill();
