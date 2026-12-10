// Password hashing, after the OWASP Password Storage Cheat Sheet:
//   Argon2id (m = 19 MiB, t = 2, p = 1) where the runtime has it (Node 24.7 and later),
//   otherwise scrypt (N = 2^17, r = 8, p = 1), which every Node has.
// Hashes are PHC strings, so the algorithm and its cost travel with each hash:
//   $argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>      $scrypt$ln=17,r=8,p=1$<salt>$<hash>
// bcrypt hashes ($2b$...) from before this module still verify, and `verify` says when a hash
// should be replaced, so the caller upgrades it at that sign-in.
import * as crypto from 'node:crypto';

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const b64 = bytes => Buffer.from(bytes).toString('base64').replace(/=+$/, '');
const unb64 = text => Buffer.from(text, 'base64');
// Tests set PASSWORD_COST=test: hashing a few hundred times at full cost would take minutes.
const cheap = process.env.PASSWORD_COST === 'test';
const ARGON = cheap ? { m: 256, t: 1, p: 1 } : { m: 19456, t: 2, p: 1 };
const SCRYPT = cheap ? { ln: 10, r: 8, p: 1 } : { ln: 17, r: 8, p: 1 };
// Argon2id is used only once this runtime has shown it can do it; otherwise scrypt.
let argonWorks = null;
export const hasArgon2 = () => argonWorks === true;
async function probe() {
  if (argonWorks !== null) return;
  try { argonWorks = typeof crypto.argon2 === 'function' && (await argon2id('probe', Buffer.alloc(16, 7), { m: 64, t: 1, p: 1 })).length === 32; }
  catch { argonWorks = false; }
}

function argon2id(password, salt, { m, t, p }, length = 32) {
  return new Promise((resolve, reject) => crypto.argon2('argon2id', { message: Buffer.from(password, 'utf8'), nonce: salt, parallelism: p, tagLength: length, memory: m, passes: t }, (error, key) => (error ? reject(error) : resolve(Buffer.from(key)))));
}
function scrypt(password, salt, { ln, r, p }, length = 32) {
  return new Promise((resolve, reject) => crypto.scrypt(Buffer.from(password, 'utf8'), salt, length, { N: 2 ** ln, r, p, maxmem: 256 * 2 ** ln * r + 1024 * 1024 }, (error, key) => (error ? reject(error) : resolve(key))));
}

// The derivations are memory-hard on purpose: at most two run at once, and a short queue keeps a
// burst of sign-ins from exhausting the instance.
let running = 0, waiting = 0;
const turns = [];
async function slot(work) {
  if (running >= 2) {
    if (waiting >= 16) throw fail('Sign-in is busy. Try again in a moment.', 429);
    waiting += 1;
    await new Promise(resolve => turns.push(resolve));
    waiting -= 1;
  }
  running += 1;
  try { return await work(); } finally { running -= 1; turns.shift()?.(); }
}

export async function hash(password) {
  const salt = crypto.randomBytes(16);
  await probe();
  return slot(async () => {
    if (hasArgon2()) return `$argon2id$v=19$m=${ARGON.m},t=${ARGON.t},p=${ARGON.p}$${b64(salt)}$${b64(await argon2id(password, salt, ARGON))}`;
    return `$scrypt$ln=${SCRYPT.ln},r=${SCRYPT.r},p=${SCRYPT.p}$${b64(salt)}$${b64(await scrypt(password, salt, SCRYPT))}`;
  });
}

const BCRYPT = /^\$2[aby]\$(\d\d)\$[./A-Za-z0-9]{53}$/;
const params = text => Object.fromEntries(text.split(',').map(pair => { const [key, value] = pair.split('='); return [key, Number(value)]; }));
export const isHash = text => typeof text === 'string' && (BCRYPT.test(text) || /^\$(argon2id\$v=19|scrypt)\$[a-z0-9=,]+\$[A-Za-z0-9+/]{16,}\$[A-Za-z0-9+/]{32,}$/.test(text));

// -> { ok, rehash }: rehash is true when the password matched a hash weaker than today's choice.
export async function verify(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return { ok: false, rehash: false };
  await probe();
  return slot(async () => {
    try {
      if (BCRYPT.test(stored)) {
        const { default: bcrypt } = await import('../vendor/bcryptjs.mjs');
        // bcrypt reads only the first 72 bytes; the hashes were made that way, so match it.
        return { ok: await bcrypt.compare(password, stored), rehash: true };
      }
      const [, scheme, ...rest] = stored.split('$');
      if (scheme === 'argon2id') {
        if (!hasArgon2()) return { ok: false, rehash: false };
        const [, cost, salt, want] = rest, used = params(cost), wanted = unb64(want);
        const got = await argon2id(password, unb64(salt), used, wanted.length);
        return { ok: crypto.timingSafeEqual(got, wanted), rehash: used.m < ARGON.m || used.t < ARGON.t };
      }
      if (scheme === 'scrypt') {
        const [cost, salt, want] = rest, used = params(cost), wanted = unb64(want);
        const got = await scrypt(password, unb64(salt), used, wanted.length);
        return { ok: crypto.timingSafeEqual(got, wanted), rehash: hasArgon2() || used.ln < SCRYPT.ln };
      }
    } catch { /* a malformed hash matches nothing */ }
    return { ok: false, rehash: false };
  });
}

// For an unknown account: spend the same effort as a real check, so the answer's timing does
// not say whether the account exists.
let decoy = null;
export async function burn(password) {
  decoy ||= hash('decoy-password-nobody-has');
  await verify(String(password ?? ''), await decoy);
}

// NIST SP 800-63B: length matters, composition rules do not; refuse what attackers try first.
const COMMON = new Set(['password', 'password1', 'password123', '12345678', '123456789', '1234567890', 'qwertyuiop', 'qwerty123', '11111111', '00000000', 'iloveyou', 'letmein123', 'welcome123', 'admin123', 'administrator', 'changeme', 'passw0rd', 'p@ssw0rd', 'abcd1234', 'abc12345', '1q2w3e4r', '1qaz2wsx', 'qwertyui', 'sunshine', 'princess', 'football', 'baseball', 'superman', 'trustno1', 'starwars', 'whatever', 'computer', 'internet', 'asdfghjk', 'asdfghjkl', 'zxcvbnm1', 'demoepos', 'demoepos1', 'demoepos123']);
export function checkNewPassword(password, { email = '', name = '' } = {}) {
  if (typeof password !== 'string' || password.length < 8) throw fail('The password needs at least 8 characters.');
  if (password.length > 200) throw fail('The password can be at most 200 characters.');
  const lower = password.toLowerCase();
  if (COMMON.has(lower) || /^(.)\1+$/.test(password)) throw fail('That password is on every attacker\'s list. Choose another.');
  if ((email && lower === email.toLowerCase()) || (name && lower === name.toLowerCase())) throw fail('The password cannot be your email or your name.');
}
