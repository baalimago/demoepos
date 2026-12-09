// Makes an auth.json entry for the director's desk without the key ever leaving your machine.
//
//   node tools/hash-key.mjs <name>            asks for the key (or invents one if you press Enter)
//   node tools/hash-key.mjs <name> --json     prints a whole auth.json with just this user
//
// Put the result in auth.json, or better, in the AUTH_JSON app secret:
//   wasmer app secrets create AUTH_JSON '{"users":[{"name":"...","hash":"$2b$..."}]}'
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import bcrypt from '../server/vendor/bcryptjs.mjs';

const name = process.argv[2];
if (!name) { console.error('Usage: node tools/hash-key.mjs <name> [--json]'); process.exit(1); }
const ask = createInterface({ input: process.stdin, output: process.stderr });
let key = (await ask.question('Admin key (at least 8 characters, Enter to generate one): ')).trim();
ask.close();
if (!key) { key = randomBytes(18).toString('base64url'); console.error(`Generated key, keep it safe: ${key}`); }
if (key.length < 8) { console.error('The key must be at least 8 characters.'); process.exit(1); }
const user = { name, hash: bcrypt.hashSync(key, 10) };
console.log(JSON.stringify(process.argv.includes('--json') ? { users: [user] } : user));
