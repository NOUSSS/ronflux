// Sonde extension : l'extension construite (dist/chrome) dans un Chromium headless, sur de vrais lives.
//
//   node .claude/skills/verifier-twitch/sonde-extension.mjs <chaîne>[,<chaîne>…] [--secondes=40] [--debug]
//                                                          [--extension=<dossier>]
//
// Chaque chaîne s'ouvre dans un profil neuf (visiteur anonyme, comme au premier passage). La
// sonde affiche les journaux [Ronflux] de la page et des workers, l'état de la vidéo toutes les
// 5 s, puis un verdict par chaîne. --debug charge une copie de l'extension avec CONFIG.debug à
// true : chaque type de lecteur essayé et la raison de son échec apparaissent. Lancer build.ps1
// avant, sinon c'est l'ancien dist/ qui est testé.
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const arg = (name) => { const a = process.argv.find((x) => x.startsWith('--' + name + '=')); return a ? a.slice(name.length + 3) : null; };
const channels = (process.argv.slice(2).find((a) => !a.startsWith('--')) || '').split(',').filter(Boolean);
const seconds = Number(arg('secondes') || 40);
if (!channels.length) { console.error('Usage : sonde-extension.mjs <chaîne>[,<chaîne>…] [--secondes=40] [--debug]'); process.exit(2); }

let extDir = resolve(arg('extension') || join(ROOT, 'dist', 'chrome'));
if (!existsSync(join(extDir, 'manifest.json'))) { console.error(`${extDir} : pas de manifest.json (lancer build.ps1).`); process.exit(2); }
const temp = [];
if (process.argv.includes('--debug')) {
  const copy = mkdtempSync(join(tmpdir(), 'ronflux-debug-'));
  temp.push(copy);
  cpSync(extDir, copy, { recursive: true });
  const content = join(copy, 'content.js');
  const code = readFileSync(content, 'utf8');
  if (!code.includes('debug: false')) { console.error('debug: false introuvable dans content.js'); process.exit(2); }
  writeFileSync(content, code.replace('debug: false', 'debug: true'));
  extDir = copy;
}

const verdicts = [];
try {
  for (const channel of channels) {
    const profile = mkdtempSync(join(tmpdir(), 'ronflux-sonde-'));
    temp.push(profile);
    const ctx = await chromium.launchPersistentContext(profile, {
      channel: 'chromium', // Chromium complet : la coquille headless par défaut ne charge pas les extensions.
      headless: true,
      args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--autoplay-policy=no-user-gesture-required'],
    });
    const t0 = Date.now();
    const ts = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5) + 's';
    const lines = [];
    const states = [];
    const onLog = (m) => {
      const t = m.text();
      if (!t.startsWith('[Ronflux')) return;
      // Les workers du lecteur sont deux : on n'affiche pas deux fois la même ligne d'affilée.
      if (lines.length && lines[lines.length - 1] === t) return;
      lines.push(t);
      console.log(`  ${ts()} ${t}`);
    };
    console.log(`\n=== ${channel}`);
    try {
      const page = await ctx.newPage();
      page.on('console', onLog);
      page.on('worker', (w) => w.on('console', onLog));
      await page.goto('https://www.twitch.tv/' + channel, { waitUntil: 'domcontentloaded' });
      for (let i = 0; i < seconds / 5; i++) {
        await page.waitForTimeout(5000);
        const s = await page.evaluate(() => {
          const v = document.querySelector('video');
          if (!v) return null;
          const adUi = !!document.querySelector('[data-a-target="video-ad-label"],[data-a-target="video-ad-countdown"]');
          const masked = !!document.querySelector('.ronflux-overlay');
          return { t: v.currentTime, paused: v.paused, muted: v.muted, h: v.videoHeight, adUi, masked };
        }).catch(() => null);
        states.push(s);
        console.log(`  ${ts()} [vidéo] ` + (s ? `t=${s.t.toFixed(1)} ${s.paused ? 'en pause' : 'lecture'} ${s.muted ? 'muet' : 'son'} ${s.h}p` +
          `${s.adUi ? ' interface-pub-Twitch' : ''}${s.masked ? ' masque-Ronflux' : ''}` : 'aucune'));
      }
    } finally {
      await ctx.close();
    }
    const has = (re) => lines.some((l) => re.test(l));
    const last = states.filter(Boolean).pop();
    let v;
    if (!has(/v\S+ chargé/)) v = 'CASSÉ : script non chargé';
    else if (!has(/worker Twitch enveloppé/) || !has(/hook installé/)) v = 'CASSÉ : worker du lecteur non enveloppé';
    else if (has(/non reconnue|aucune playlist maîtresse connue|erreur dans le hook/)) v = 'CASSÉ : format Twitch non reconnu (voir les avertissements)';
    else if (!last || last.t < 5) v = 'CASSÉ ? la vidéo ne progresse pas';
    else if (has(/bloquée → flux de secours/)) v = 'pub bloquée : ' + lines.find((l) => /bloquée →/.test(l)).replace(/^.*flux de secours /, '');
    else if (has(/aucun flux de secours/)) v = 'pub masquée (aucun flux sans pub)';
    else if (has(/pub détectée/)) v = 'pub détectée, issue inconnue';
    else if (states.some((s) => s && s.adUi)) v = 'PUB VUE sans détection (marqueurs changés ?)';
    else v = 'pas de pub';
    verdicts.push([channel, v]);
  }
} finally {
  for (const d of temp) rmSync(d, { recursive: true, force: true });
}
console.log('\nVerdicts :');
for (const [c, v] of verdicts) console.log('  ' + c.padEnd(22) + v);
