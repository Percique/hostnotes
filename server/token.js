// Access token CLI: npm run token -- create <name> <capture|full> | list | revoke <name>
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Tokens } from './tokens.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.DATA_DIR ?? path.join(root, 'data');
const [cmd, ...args] = process.argv.slice(2);
const usage = 'Usage: npm run token -- create <name> <capture|full> | list | revoke <name>';

try {
  const tokens = new Tokens(dataDir);
  if (cmd === 'create') {
    const [name, scope] = args;
    if (!name || !scope || args.length !== 2) {
      console.error(usage);
      process.exit(1);
    }
    const { token, entry } = tokens.create(name, scope);
    // Print only the raw token to stdout so scripts can capture it cleanly.
    process.stdout.write(token + '\n');
    console.error(`Token "${entry.name}" (${entry.scope}) created. Save it now — it will not be shown again.`);
  } else if (cmd === 'list') {
    const list = tokens.list();
    if (!list.length) {
      console.log('No tokens.');
    } else {
      for (const t of list) console.log(`${t.name}\t${t.scope}\t${t.created}`);
    }
  } else if (cmd === 'revoke') {
    const [name] = args;
    if (!name || args.length !== 1) {
      console.error(usage);
      process.exit(1);
    }
    if (!tokens.revoke(name)) {
      console.error(`Token "${name}" not found.`);
      process.exit(1);
    }
    console.log(`Token "${name}" revoked.`);
  } else {
    console.error(usage);
    process.exit(1);
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
