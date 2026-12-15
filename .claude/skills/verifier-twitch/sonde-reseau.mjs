// Sonde réseau : ce que Twitch sert aujourd'hui, sans navigateur ni extension.
//
//   node .claude/skills/verifier-twitch/sonde-reseau.mjs [--chaines=a,b] [--types=site/web,highlighter/web]
//                                                       [--proxys] [--passages=3]
//
// Pour chaque chaîne (par défaut les ~30 lives les plus regardés) et chaque type de lecteur :
// jeton PlaybackAccessToken anonyme, playlist maîtresse usher, première playlist média, marqueurs
// de pub (le motif AD_RE et la liste des types sont lus dans src/ronflux.user.js). --proxys ajoute
// les proxys de playlist de CONFIG.playlistProxies (API TTV.LOL). Les résultats varient d'une
// minute à l'autre : faire plusieurs passages (--passages) avant de conclure.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC = readFileSync(join(ROOT, 'src', 'ronflux.user.js'), 'utf8');
const CID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const UA = 'agent-local';
const AD_RE = new RegExp((/const AD_RE = \/(.+)\/(\w*);/.exec(SRC) || [, 'stitched-ad|twitch-ad-quartile|x-tv-twitch-ad', 'i'])[1], 'i');
const MAIN_TYPE = (/forceMainPlayerType: '([\w-]+)'/.exec(SRC) || [])[1];
const BACKUP_TYPES = [...SRC.matchAll(/\{ playerType: '([\w-]+)', platform: '(\w+)' \}/g)].map((m) => m[1] + '/' + m[2]);
const PROXIES = ((/playlistProxies: \[([^\]]*)\]/.exec(SRC) || [])[1] || '').match(/https:\/\/[\w.-]+/g) || [];

const arg = (name) => { const a = process.argv.find((x) => x.startsWith('--' + name + '=')); return a ? a.slice(name.length + 3) : null; };
const types = arg('types') ? arg('types').split(',') : [...new Set(['site/web', MAIN_TYPE && MAIN_TYPE + '/web', ...BACKUP_TYPES].filter(Boolean))];
const passages = Number(arg('passages') || 1);
const withProxies = process.argv.includes('--proxys');

const Q = 'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!, $platform: String!) {' +
  '  streamPlaybackAccessToken(channelName: $login, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) {    value    signature    __typename  }' +
  '  videoPlaybackAccessToken(id: $vodID, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) {    value    signature    __typename  }}';

async function get(url, init = {}) {
  const r = await fetch(url, { ...init, headers: { 'User-Agent': UA, ...(init.headers || {}) }, signal: AbortSignal.timeout(15000) });
  return { status: r.status, text: await r.text() };
}

async function gql(body) {
  const r = await get('https://gql.twitch.tv/gql', { method: 'POST', headers: { 'Client-ID': CID }, body: JSON.stringify(body) });
  try { return JSON.parse(r.text); } catch { return { erreur: 'HTTP ' + r.status }; }
}

// Lit la playlist maîtresse puis la première playlist média : 'pub:PREROLL', 'pub:MIDROLL', 'ok' ou une erreur.
async function verdict(master) {
  if (!/#EXT-X-STREAM-INF/.test(master)) return 'ERREUR maîtresse sans #EXT-X-STREAM-INF';
  const media = master.split('\n').find((l) => l.startsWith('http'));
  // Formes reconnues par isMediaPlaylistUrl de Ronflux.
  if (!/ttvnw\.net\/v1\/playlist\//.test(media) && !/video-weaver.*\.m3u8/.test(media)) return 'ERREUR URL média inconnue : ' + media.slice(0, 80);
  const p = await get(media);
  if (p.status !== 200) return 'ERREUR média HTTP ' + p.status;
  if (!AD_RE.test(p.text)) return 'ok';
  return 'pub:' + ((/X-TV-TWITCH-AD-ROLL-TYPE="(\w+)"/.exec(p.text) || [])[1] || '?');
}

async function viaType(login, type) {
  const [playerType, platform] = type.split('/');
  const j = await gql({ operationName: 'PlaybackAccessToken_Template', query: Q, variables: { login, isLive: true, isVod: false, vodID: '', playerType, platform } });
  const tok = j?.data?.streamPlaybackAccessToken;
  if (!tok) return 'ERREUR jeton : ' + JSON.stringify(j?.errors || j).slice(0, 100);
  const u = new URL(`https://usher.ttvnw.net/api/channel/hls/${login}.m3u8`);
  const params = { sig: tok.signature, token: tok.value, allow_source: 'true', fast_bread: 'true', p: String(Math.floor(Math.random() * 1e7)), player_backend: 'mediaplayer', supported_codecs: 'h264', platform: 'web' };
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const m = await get(u.href);
  if (m.status !== 200) return 'ERREUR usher HTTP ' + m.status;
  return verdict(m.text);
}

async function viaProxy(login, server) {
  const r = await get(server + '/playlist/' + encodeURIComponent(`${login}.m3u8?platform=web&allow_source=true&allow_audio_only=true&fast_bread=true&supported_codecs=h264`), { headers: { Referer: 'https://player.twitch.tv' } });
  if (r.status !== 200) return 'ERREUR proxy HTTP ' + r.status;
  return verdict(r.text);
}

async function topChannels() {
  // first: 30 au plus (au-delà, Twitch renvoie streams: null).
  const j = await gql({ query: 'query { streams(first: 30) { edges { node { broadcaster { login } } } } }' });
  return (j?.data?.streams?.edges || []).map((e) => e.node.broadcaster.login);
}

const channels = arg('chaines') ? arg('chaines').split(',') : await topChannels();
if (!channels.length) { console.error('Aucune chaîne en live trouvée (requête GraphQL refusée ?)'); process.exit(2); }
const columns = [...types, ...(withProxies ? PROXIES.map((s) => 'proxy:' + new URL(s).host) : [])];
console.log(`Motif de pub : ${AD_RE.source}\nFlux principal : ${MAIN_TYPE || 'site'}/web\nColonnes : ${columns.join(' | ')}\n`);

const score = Object.fromEntries(columns.map((c) => [c, { ok: 0, pub: 0, erreur: 0 }]));
const prerollChannels = new Set();
for (let pass = 1; pass <= passages; pass++) {
  console.log(`--- passage ${pass}/${passages} (${new Date().toLocaleTimeString('fr-FR')})`);
  for (const login of channels) {
    const row = [];
    for (const c of columns) {
      const res = await (c.startsWith('proxy:') ? viaProxy(login, 'https://' + c.slice(6)) : viaType(login, c)).catch((e) => 'ERREUR ' + e.message);
      row.push(res);
      if (res === 'ok') score[c].ok++; else if (res.startsWith('pub')) score[c].pub++; else score[c].erreur++;
    }
    if (row[0].startsWith('pub')) prerollChannels.add(login);
    // On n'affiche que les chaînes où au moins une colonne a une pub ou une erreur.
    if (row.some((r) => r !== 'ok')) console.log(login.padEnd(22), row.join(' | '));
  }
}
console.log('\nBilan par colonne (ok / pub / erreur) :');
for (const c of columns) console.log('  ' + c.padEnd(34), `${score[c].ok} / ${score[c].pub} / ${score[c].erreur}`);
console.log(`\nChaînes avec pub sur ${columns[0]} : ${[...prerollChannels].join(',') || 'aucune'}`);
