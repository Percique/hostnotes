// Reset password (and optionally username): npm run password [-- --user <name>]
// Restart the server afterwards.
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { Auth } from './auth.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
let username;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--user') {
    username = args[++i];
    if (username === undefined) {
      console.error('Usage: npm run password [-- --user <name>]');
      process.exit(1);
    }
  } else if (a.startsWith('--user=')) {
    username = a.slice(7);
  } else {
    console.error('Usage: npm run password [-- --user <name>]');
    process.exit(1);
  }
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const password = await rl.question('New password (visible while typing): ');
rl.close();
try {
  const auth = new Auth(process.env.DATA_DIR ?? path.join(root, 'data'));
  await auth.setPassword(password, username);
  console.log(username !== undefined ? `Credentials updated for "${auth.username}". Restart the server.` : 'Password updated. Restart the server.');
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
