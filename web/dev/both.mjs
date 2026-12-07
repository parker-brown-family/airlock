// `npm run dev` in web/: the mock gateway and ledger in web/dev/run, and the web server pointed at them.
// To use the real services instead, run the root's `npm run dev` and then `npm start` here.
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url));
const env = { ...process.env, AIRLOCK_RUN: process.env.AIRLOCK_RUN ?? join(HERE, 'run') };
const kids = [spawn(process.execPath, [join(HERE, 'mock.mjs')], { env, stdio: 'inherit' }), spawn(process.execPath, [join(HERE, '..', 'server.ts')], { env, stdio: 'inherit' })];
const stop = () => { kids.forEach((k) => k.kill('SIGTERM')); process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
kids.forEach((k) => k.on('exit', (c) => { if (c) { console.error('a child exited', c); stop(); } }));
