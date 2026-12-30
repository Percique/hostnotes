// Demo dataset generator: node test/tools/seed.js <data-dir> [count]
import fs from 'node:fs';
import path from 'node:path';
import { serializeFile } from '../../server/files.js';

const [dir, count = '5000'] = process.argv.slice(2);
if (!dir || fs.existsSync(dir)) { console.error('Provide a new, non-existent directory path'); process.exit(1); }
const notes = path.join(dir, 'notes');
fs.mkdirSync(notes, { recursive: true });

let seed = 7;
const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
const W = 'morning city reading checklist idea project conversation question answer book chapter thought trail meeting plan week result draft example decision habit memory letter lesson recipe journey route ticket window light calm order'.split(' ');
const text = (n) => Array.from({ length: n }, () => W[rnd(W.length)]).join(' ');
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const now = Date.now();

const LONG_FOLDER = 'A very long folder name to check clean sidebar truncation';
const DEMO_FOLDERS = [
  'Home/Renovation',
  'Home/Recipes',
  'Books/Reading',
  'Books/Finished',
  'Travel/2026',
  'Travel/Ideas',
  'Work/Projects',
  'Ideas',
  'Journal',
  'Study/Spanish',
  'Health',
  LONG_FOLDER,
];

// Create ~300 folders (including nested folders, an empty folder, a long name, and an archive tree).
const archiveFolders = [];
for (let y = 2021; y <= 2025; y++) {
  for (let m = 1; m <= 12; m++) {
    const mm = String(m).padStart(2, '0');
    for (let w = 1; w <= 4; w++) {
      archiveFolders.push(`Archive/${y}/${mm}/Week ${w}`);
    }
  }
}
const EXTRA_ARCHIVE = archiveFolders.slice(0, 224);

const ALL_DIRS = [
  ...DEMO_FOLDERS,
  'Empty folder',
  ...EXTRA_ARCHIVE,
];
for (const rel of ALL_DIRS) {
  fs.mkdirSync(path.join(notes, rel), { recursive: true });
}

// Folder styles (data/folders.json): calm colors and icons.
const folderStyles = {
  Travel: { icon: '✈️', color: 'blue' },
  'Travel/2026': { icon: null, color: 'blue' },
  'Travel/Ideas': { icon: null, color: 'teal' },
  Home: { icon: '🏠', color: 'orange' },
  'Home/Recipes': { icon: '🍳', color: 'orange' },
  'Home/Renovation': { icon: null, color: 'yellow' },
  Books: { icon: '📚', color: 'purple' },
  'Books/Reading': { icon: null, color: 'purple' },
  'Books/Finished': { icon: null, color: 'gray' },
  Work: { icon: '💼', color: 'teal' },
  'Work/Projects': { icon: null, color: 'teal' },
  Ideas: { icon: '💡', color: 'yellow' },
  Health: { icon: '🌿', color: 'green' },
  Study: { icon: null, color: 'blue' },
  'Study/Spanish': { icon: null, color: 'red' },
  Journal: { icon: '📝', color: 'gray' },
  Archive: { icon: '📦', color: 'gray' },
  'Empty folder': { icon: null, color: 'gray' },
  [LONG_FOLDER]: { icon: null, color: 'purple' },
};
fs.writeFileSync(path.join(dir, 'folders.json'), JSON.stringify(folderStyles, null, 2) + '\n');

function writeFast(folder, title, body, id, at, pinned) {
  const targetDir = folder ? path.join(notes, folder) : notes;
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(
    path.join(targetDir, `${title}.md`),
    serializeFile({ id, created: at, updated: at, pinned }, `# ${title}\n\n${body}`),
  );
}

for (let i = 0; i < Number(count); i++) {
  const at = now - 86400000 * 2 - rnd(1e6) * 60000;
  // ~70% in demo folders and root, ~30% spread across the 300-folder archive.
  const folder = i % 10 === 0
    ? ''
    : i % 3 === 0
      ? EXTRA_ARCHIVE[rnd(EXTRA_ARCHIVE.length)]
      : DEMO_FOLDERS[rnd(DEMO_FOLDERS.length)];
  writeFast(
    folder,
    `${cap(text(3))} ${i}`,
    `${cap(text(20 + rnd(60)))}.\n\n- ${text(4)}\n- ${text(5)}\n\n${cap(text(40 + rnd(150)))}.`,
    `seed-${i}-xxxx`,
    at,
  );
}

writeFast('Travel/2026', 'Weekend in Kyoto', `Leaving Friday evening, back Sunday night. Collecting the route here, gear checklist in [[Packing list]].

## Before leaving

- [x] Train tickets
- [ ] Charger and ==travel adapter==
- [ ] Comfortable shoes

## Places to walk

- **Fushimi Inari** before sunrise
- Philosopher's Path, *best in the morning*
    - enter from the north bridge
    - about an hour at an easy pace
- Nishiki Market for lunch

> Do not try to see everything. Two places a day, leave the rest for wandering.

| Day | Morning | Evening |
|---|---|---|
| Saturday | Fushimi Inari | Gion |
| Sunday | Nishiki Market | Train home |

1. Check the weather
2. Confirm the [guesthouse](https://example.com)

\`\`\`js
const days = ['sat', 'sun']; // plain Markdown code blocks
\`\`\`

---

Photo album slug: \`kyoto-26\``, 'demo-kyoto', now - 60000, true);

writeFast('Travel/2026', 'Packing list', '- [ ] Passport\n- [ ] Paperback book', 'demo-packing', now - 3600000);
writeFast('Home/Recipes', 'Sunday sourdough', 'Mix flour and water first, rest forty minutes for autolyse before folding in the levain and salt.', 'demo-sourdough-1', now - 7200000);
writeFast('', 'Quick thoughts', 'A small unfiled note to check the No folder view and editor breadcrumbs.', 'demo-unfiled-1', now - 10800000);
writeFast(LONG_FOLDER, 'Note in a long folder', 'Verifies how long folder names truncate cleanly in the sidebar tree and editor header.', 'demo-long-folder-1', now - 14400000);
writeFast('Ideas', 'Large note', Array.from({ length: 180 }, (_, i) => `## Section ${i}\n\n${cap(text(60))}. **${text(2)}** and *${text(2)}*\n\n- ${text(5)}\n- [ ] ${text(4)}`).join('\n\n'), 'demo-large-1', now - 86400000);
