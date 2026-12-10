// Adds or updates a director's desk user in auth.json. Run it through make:
//
//   make user                           asks for the username and the password
//   make user <username>                asks for the password (Enter invents one)
//   make user <username> <password>     no questions
//   make user <username> undefined      no questions, invents a password
//
// or directly: node tools/make-user.mjs [username] [password] [--generate] [--role owner|admin|moderator] [--file auth.json]
//
// An existing user gets a new hash, everyone else in the file is left alone. The password is
// hashed on your machine and only the hash is written. The server puts auth.json in place when
// it starts: a new entry becomes a user with that role (admin unless --role says otherwise), a
// changed hash replaces the password, a removed entry loses its access. Commit auth.json to ship it, or
// put the printed AUTH_JSON line in the app secret, which wins over the file:
//   wasmer app secrets create AUTH_JSON '<the line>'
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { hash as hashPassword } from '../server/iam/passwords.mjs';

const MIN = 8;
const args = process.argv.slice(2);
const fileAt = args.indexOf('--file');
const file = fileAt >= 0 ? args.splice(fileAt, 2)[1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'auth.json');
const roleAt = args.indexOf('--role');
const role = roleAt >= 0 ? args.splice(roleAt, 2)[1] : null;
const genAt = args.indexOf('--generate');
const generate = genAt >= 0 && args.splice(genAt, 1).length > 0;
const interactive = process.stdin.isTTY && process.stdout.isTTY;

function fail(message) { console.error(message); process.exit(1); }

// Asks one question on the terminal. With hidden, what is typed is not shown.
function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.on('SIGINT', () => { process.stdout.write('\n'); process.exit(130); });
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer.trim());
    });
    if (hidden) rl._writeToOutput = () => {};
  });
}

function readUsers() {
  if (!existsSync(file)) return [];
  let existing;
  try { existing = JSON.parse(readFileSync(file, 'utf8')); } catch {
    fail(`${file} is not valid JSON. Fix or remove it first, so nobody is dropped by accident.`);
  }
  return Array.isArray(existing?.users) ? existing.users.filter((u) => u && typeof u.name === 'string') : [];
}

if (!file) fail('Usage: node tools/make-user.mjs [username] [password] [--generate] [--file auth.json]');
const users = readUsers();

let name = (args[0] || '').trim();
if (!name) {
  if (!interactive) fail('Usage: make user <username> [<password>|undefined]');
  if (users.length) console.log(`Users in auth.json: ${users.map((u) => u.name).join(', ')}`);
  name = await ask('Username: ');
  if (!name) fail('The username must not be empty.');
}
const entry = users.find((u) => u.name === name);

let password = args[1] || '';
let invented = false;
if (!password && !generate && interactive) {
  console.log(entry ? `"${name}" exists and gets a new password.` : `"${name}" is a new user.`);
  for (;;) {
    password = await ask(`Password (at least ${MIN} characters, Enter to invent one): `, { hidden: true });
    if (!password) break;
    if (password.length < MIN) { console.log(`That is shorter than ${MIN} characters, try again.`); continue; }
    if (await ask('Repeat it: ', { hidden: true }) === password) break;
    console.log('Those did not match, try again.');
  }
}
if (!password) { password = randomBytes(18).toString('base64url'); invented = true; }
if (password.length < MIN) fail(`The password must be at least ${MIN} characters.`);

// Argon2id where this Node has it (24.7 and later), else scrypt; the server reads both.
const hash = await hashPassword(password);
if (entry) { entry.hash = hash; if (role) entry.role = role; } else users.push({ name, hash, ...(role ? { role } : {}) });
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, JSON.stringify({ users }, null, 2) + '\n');

console.log('Credential');
console.log(`  username: ${name}`);
// A password you typed at the hidden prompt stays off the screen.
console.log(`  password: ${invented || args[1] ? password : '(the one you typed)'}`);
console.log();
console.log('Updated auth.json');
console.log(`  path: ${file}`);
console.log(`  users: ${users.length}`);
console.log();
console.log('Hash Entry');
console.log(`  ${JSON.stringify({ name, hash })}`);
console.log();
console.log('AUTH_JSON');
console.log(`  ${JSON.stringify({ users })}`);
