// Packs the app into 4 files for an API-based Vercel deployment:
//   public/index.html (CSS inlined), app.src.js (local modules pre-bundled, npm deps external),
//   package.json (deps + build script), api/token.js
import { build } from 'esbuild';
import fs from 'node:fs';
const out = 'deploy';
fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out + '/public', { recursive: true }); fs.mkdirSync(out + '/api', { recursive: true });
await build({ entryPoints: ['src/app.js'], bundle: true, format: 'esm', outfile: out + '/app.src.js', external: ['@google/genai', 'jspdf', 'qrcode'], legalComments: 'none' });
const css = fs.readFileSync('public/styles.css', 'utf8');
const html = fs.readFileSync('public/index.html', 'utf8').replace('<link rel="stylesheet" href="/styles.css">', `<style>${css}</style>`);
fs.writeFileSync(out + '/public/index.html', html);
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
fs.writeFileSync(out + '/package.json', JSON.stringify({ name: pkg.name, private: true, type: 'module',
  scripts: { build: 'esbuild app.src.js --bundle --minify --format=esm --target=es2020 --outfile=public/app.bundle.js' },
  dependencies: { ...pkg.dependencies, esbuild: pkg.devDependencies.esbuild } }, null, 2));
fs.copyFileSync('api/token.js', out + '/api/token.js');
console.log('deploy/ ready');
