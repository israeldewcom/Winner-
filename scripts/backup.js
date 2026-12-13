// Consistent online backup: node scripts/backup.js [directory]
import { mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { sql } from '../src/db.js';
import { config } from '../src/config.js';

const dir = resolve(process.argv[2] || resolve(config.root, 'backups'));
mkdirSync(dir, { recursive: true });
const file = resolve(dir, `nairapay-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
sql.prepare('VACUUM INTO ?').run(file);
for (const old of readdirSync(dir).filter(f => /^nairapay-.*\.db$/.test(f)).sort().slice(0, -14)) unlinkSync(resolve(dir, old));
console.log('Backup written:', file);
