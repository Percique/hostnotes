import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const target = 'http://localhost:4321';

function walkFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

/**
 * Optional private CSS/font override: if web/custom/custom.css exists at build time,
 * bundle it after the main stylesheet and copy any static font assets under web/custom/fonts/.
 * When absent, the build output is completely unchanged.
 */
function customCssPlugin() {
  const VIRTUAL_ID = 'virtual:custom-css';
  const RESOLVED_EMPTY = '\0virtual:custom-css-empty';
  let rootDir = '';
  let outDir = '';
  let customCssPath = '';

  return {
    name: 'hostnotes-custom-css',
    configResolved(cfg) {
      rootDir = cfg.root;
      outDir = path.resolve(cfg.root, cfg.build.outDir);
      customCssPath = path.resolve(rootDir, 'custom', 'custom.css');
    },
    resolveId(id) {
      if (id !== VIRTUAL_ID) return null;
      if (fs.existsSync(customCssPath)) return customCssPath;
      return RESOLVED_EMPTY;
    },
    load(id) {
      if (id === RESOLVED_EMPTY) return '';
      return null;
    },
    writeBundle() {
      const customFontsDir = path.resolve(rootDir, 'custom', 'fonts');
      if (!fs.existsSync(customCssPath) || !fs.existsSync(customFontsDir)) return;
      const destFontsDir = path.join(outDir, 'fonts');
      fs.mkdirSync(destFontsDir, { recursive: true });
      for (const rel of walkFiles(customFontsDir)) {
        const src = path.join(customFontsDir, rel);
        const dest = path.join(destFontsDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
      }
    },
  };
}

/** Generates web/dist/sw.js with the exact list of shell assets and lazy chunks for this build. */
function buildServiceWorkerPlugin() {
  let outDir = '';
  let rootDir = '';
  return {
    name: 'hostnotes-build-sw',
    apply: 'build',
    configResolved(cfg) {
      rootDir = cfg.root;
      outDir = path.resolve(cfg.root, cfg.build.outDir);
    },
    closeBundle() {
      const templatePath = path.resolve(rootDir, 'sw-template.js');
      if (!fs.existsSync(templatePath) || !fs.existsSync(outDir)) return;
      const files = walkFiles(outDir)
        .filter((rel) => rel !== 'sw.js' && !rel.endsWith('.map'))
        .sort();
      const hash = crypto.createHash('sha256');
      for (const rel of files) {
        const abs = path.join(outDir, rel);
        hash.update(rel);
        hash.update(fs.readFileSync(abs));
      }
      const version = hash.digest('hex').slice(0, 12);
      const urls = files.map((rel) => `/${rel}`);
      const tpl = fs.readFileSync(templatePath, 'utf8');
      const rendered = tpl
        .replaceAll('__SW_VERSION__', JSON.stringify(version))
        .replaceAll('__PRECACHE_URLS__', JSON.stringify(urls, null, 2));
      fs.writeFileSync(path.join(outDir, 'sw.js'), rendered);
    },
  };
}

export default defineConfig({
  plugins: [react(), customCssPlugin(), buildServiceWorkerPlugin()],
  build: { assetsDir: 'build', assetsInlineLimit: 0, chunkSizeWarningLimit: 900 },
  server: { proxy: { '/api': target, '/assets': target }, fs: { allow: ['..'] } },
});
