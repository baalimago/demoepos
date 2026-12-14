import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const env = process.env;
const here = new URL('.', import.meta.url).pathname;
const repo = join(here, '..');
// wasmer.toml mounts the repo at /app, /public and /db; a Node deploy (Anybuild) runs it in place.
const mounted = (abs, rel) => existsSync(abs) ? abs : join(repo, rel);
const pkg = (() => { try { return JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')); } catch { return {}; } })();

export const config = {
  version: pkg.version || 'dev',
  repoDir: repo,
  port: Number(env.PORT || 8080),
  dataDir: env.DATA_DIR || '/data',
  publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''), // e.g. https://demoepos.wasmer.app; else taken from the request
  publicDir: env.PUBLIC_DIR || mounted('/public', 'public'),
  dbDir: env.DB_DIR || mounted('/db', 'db'), // db/migrations/*.sql
  // OpenRouter serves both the story model (chat) and the painter (POST /api/v1/images).
  openrouterKey: env.OPENROUTER_API_KEY || '',
  openrouterBase: env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
  // Lorentz 2026-12-14: "swap to DeepSeek Flash, the latest": text is about 30 times cheaper than
  // Gemini 4 Neon ($0.10/$0.40 vs $3/$15 per million). The picture check follows it (it reads images).
  textModel: env.TEXT_MODEL || 'deepseek/deepseek-v4.1-flash-1214',
  // Text calls of a chapter go through OpenRouter's Batch API at about half the price (server/openrouter.mjs);
  // TEXT_BATCH=off sends them the normal way. A batch not back in time is sent the normal way.
  batch: env.TEXT_BATCH !== 'off',
  batchJson: env.BATCH_JSON === 'on', // JSON replies through batches too (off: nested JSON came back flattened)
  batchWaitMinutes: Math.max(1, Number(env.BATCH_WAIT_MINUTES || 30)),
  batchPollSeconds: Math.max(0.05, Number(env.BATCH_POLL_SECONDS || 20)),
  textFallbacks: (env.TEXT_FALLBACKS ?? 'anthropic/claude-fable-5.2,openai/gpt-6.2-astra').split(',').map(s => s.trim()).filter(Boolean),
  // Looks at the finished picture and reports where faces and subjects are (must accept images).
  judgeModel: env.JUDGE_MODEL || env.TEXT_MODEL || 'google/gemini-4-neon', // picks the most realistic course of a chapter; a cheap model will do
  visionModel: env.VISION_MODEL || env.TEXT_MODEL || 'google/gemini-4-neon',
  // Set only when the environment names them; otherwise these jobs follow the narrator's model (models.mjs).
  judgeModelOwn: env.JUDGE_MODEL || '',
  visionModelOwn: env.VISION_MODEL || '',
  // Lorentz, 2026-12-10: "Let's try some nano banana 3 btw instead of gpt-image 2". A story can choose another on the desk.
  imageModel: env.IMAGE_MODEL || 'google/gemini-nano-banana-3',
  // Sent only to image models that take a resolution: '1K' is plenty for a panel and the cheapest tier.
  imageResolution: env.IMAGE_RESOLUTION ?? '1K',
  oauth: {
    google: { id: env.GOOGLE_CLIENT_ID || '', secret: env.GOOGLE_CLIENT_SECRET || '' },
    github: { id: env.GITHUB_CLIENT_ID || '', secret: env.GITHUB_CLIENT_SECRET || '' },
  },
  // Votes (server/support.mjs): readers can buy votes for their account through Stripe
  // Checkout. Nothing is sold until STRIPE_SECRET_KEY is set; a test key (sk_test_) shows a
  // "test mode" note on the page. STRIPE_WEBHOOK_SECRET is the signing secret of the webhook
  // endpoint /api/stripe/webhook; without it a payment is confirmed when the buyer returns.
  stripeKey: env.STRIPE_SECRET_KEY || '',
  stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
  stripeBase: (env.STRIPE_BASE_URL || 'https://api.stripe.com').replace(/\/+$/, ''),
  // 'on' lets Stripe Tax work out the VAT per buyer country (needs Stripe Tax set up); otherwise
  // the price is charged as it stands, VAT included.
  stripeAutomaticTax: env.STRIPE_AUTOMATIC_TAX === 'on',
  supportCurrency: (env.SUPPORT_CURRENCY || 'usd').toLowerCase(),
  // Votes as a currency (Lorentz, 2026-12-10): "10 votes for $1", the only thing sold. A
  // signed-in reader may buy any whole amount up to superVoteMax, as often as they like.
  superVotesPerUnit: Math.max(1, Number(env.SUPER_VOTES_PER_UNIT || 10)),
  superVoteMax: Math.max(1, Number(env.SUPER_VOTE_MAX || 5000)),
  musicModel: env.MUSIC_MODEL || 'google/lyria-3-clip-preview',
  imageQuality: env.IMAGE_QUALITY ?? 'medium',
  // JPEG so the server can crop and resize it (images.mjs); 90 keeps the master clean for that.
  imageFormat: env.IMAGE_FORMAT ?? 'jpeg',
  imageCompression: Number(env.IMAGE_COMPRESSION ?? 90),
  // How long each poll stays open. The proof of concept runs fast; a real story sets 1440 (daily).
  pollMinutes: Number(env.POLL_MINUTES || 30),
  // New stories: founding options written fresh for each vote, and readers pick each hero at the pitch.
  freshFounding: env.FOUNDING_OPTIONS !== 'fixed',
  heroPicks: env.HERO_PICKS !== 'off',
  pipeline: ['full', 'lean'].includes(env.PIPELINE) ? env.PIPELINE : 'v3', // how chapters are made (server/lean.mjs); a story's own dial wins
  pollStyle: env.POLL_STYLE === 'decision' ? 'decision' : 'questions', // how readers steer; a story's own dial wins
  // Voting abuse: how many different readers (cookies) one network address may vote as in one
  // poll, and how many vote requests it may send a minute. One address is often a household,
  // an office or a phone carrier, so the first is not 1.
  votesPerAddress: Math.max(1, Number(env.VOTES_PER_ADDRESS || 3)),
  voteRequestsPerMinute: Math.max(1, Number(env.VOTE_REQUESTS_PER_MINUTE || 30)),
  // Which entry of X-Forwarded-For is the client, counted from the right (1 = the last, the one
  // our own edge proxy added). Entries further left are whatever the client chose to send.
  forwardedHop: Math.max(1, Number(env.FORWARDED_HOP || 1)),
  // How long a background job may go without a heartbeat before the next tick treats it as dead.
  leaseSeconds: Number(env.LEASE_SECONDS || 120),
};
