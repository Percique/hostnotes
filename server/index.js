import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;
const port = Number(env.PORT ?? 4321);
const host = env.HOST ?? '127.0.0.1';

const app = await createApp({
  dataDir: env.DATA_DIR ?? path.join(root, 'data'),
  indexDir: env.INDEX_DIR,
  webDir: env.WEB_DIR ?? path.join(root, 'web', 'dist'),
  trustProxy: env.TRUST_PROXY === '1',
  secureCookie: env.SECURE_COOKIE === '1',
});
app.store.watch();
await app.listen({ port, host });

console.log(`Hostnotes: http://localhost:${port}`);
if (!app.auth.configured) console.log(`Create your account at:\n  http://localhost:${port}/#setup=${app.auth.setupCode}`);

for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => app.close().then(() => process.exit(0)));
