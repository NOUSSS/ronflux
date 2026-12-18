// Captures du site sur ordinateur et téléphone, pour prouver un changement de site/ :
//
//   node tools/captures.mjs [adresse]      → dist/captures/ordinateur.png, telephone.png
//
// L'adresse est celle d'un site servi : par défaut http://localhost:5181, celui de
// `npm --prefix site run preview -- --port 5181` (configuration « site-build » de
// .claude/launch.json). Pages entières, deviceScaleFactor 2 pour qu'une personne les relise.
// Navigateur : celui de `npx playwright install --no-shell chromium`, ou CHROMIUM=<exécutable>
// (sessions cloud : /opt/pw-browsers/chromium).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, devices } from 'playwright';

const racine = fileURLToPath(new URL('..', import.meta.url));
const sortie = join(racine, 'dist', 'captures');
const site = process.argv[2] || 'http://localhost:5181';
if (!/^https?:\/\/\S+$/.test(site)) {
  console.error('usage : node tools/captures.mjs [adresse du site]');
  process.exit(2);
}
mkdirSync(sortie, { recursive: true });

const ecrans = [
  { nom: 'ordinateur', options: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 } },
  { nom: 'telephone', options: devices['iPhone 13'] },
];

const navigateur = await chromium.launch(
  process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : { channel: 'chromium' },
);
let erreurs = 0;
try {
  for (const { nom, options } of ecrans) {
    const page = await navigateur.newPage(options);
    page.on('pageerror', (e) => { erreurs++; console.error(`${nom} : erreur de page : ${e.message}`); });
    page.on('console', (m) => { if (m.type() === 'error') { erreurs++; console.error(`${nom} : console : ${m.text()}`); } });
    await page.goto(site, { waitUntil: 'networkidle' });
    await page.evaluate(() => document.fonts.ready);
    const fichier = join(sortie, `${nom}.png`);
    await page.screenshot({ path: fichier, fullPage: true });
    console.log(fichier);
    await page.close();
  }
} finally {
  await navigateur.close();
}
process.exit(erreurs ? 1 : 0);
