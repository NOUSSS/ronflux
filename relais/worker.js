// Relais de Ronflux : demande à Twitch la playlist maîtresse d'une chaîne depuis Cloudflare et la
// renvoie telle quelle. Twitch décide la pub à la création de la session, d'après l'adresse IP
// qui appelle usher ; quand il l'impose à l'IP d'un spectateur sur une chaîne, seule une session
// créée ailleurs donne le live. Le lecteur lit ensuite playlists média et segments directement
// chez Twitch : le relais ne voit passer que cette playlist, quelques kilo-octets.
//
// Même API que les proxys TTV.LOL (cfg.playlistProxies) :
//   GET /playlist/<chaîne>.m3u8%3F<paramètres usher>  (chemin encodé d'un bloc)
// Seul supported_codecs est repris des paramètres ; rien de l'utilisateur ne part vers Twitch
// (ni cookie, ni jeton, ni en-tête) : la demande est celle d'un visiteur anonyme.

const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const PLAYER_TYPE = 'highlighter';
const TIMEOUT_MS = 4000;

const QUERY =
  'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!, $platform: String!) {' +
  '  streamPlaybackAccessToken(channelName: $login, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) {    value    signature    __typename  }' +
  '  videoPlaybackAccessToken(id: $vodID, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) {    value    signature    __typename  }}';

const CORS = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

function reply(status, body, type) {
  return new Response(body, { status, headers: Object.assign({ 'Content-Type': type || 'text/plain; charset=utf-8' }, CORS) });
}

function randomHex(bytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function accessToken(channel, signal) {
  const resp = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    signal,
    headers: { 'Client-ID': CLIENT_ID, 'Device-ID': randomHex(16), 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify({
      operationName: 'PlaybackAccessToken_Template',
      query: QUERY,
      variables: { isLive: true, login: channel, isVod: false, vodID: '', playerType: PLAYER_TYPE, platform: 'web' },
    }),
  });
  if (!resp.ok) throw new Error('GQL HTTP ' + resp.status);
  const json = await resp.json();
  const tok = json && json.data && json.data.streamPlaybackAccessToken;
  if (!tok || !tok.value || !tok.signature) return null;
  return tok;
}

async function master(channel, codecs, signal) {
  const tok = await accessToken(channel, signal);
  if (!tok) return reply(404, 'chaîne introuvable ou hors ligne');
  const u = new URL('https://usher.ttvnw.net/api/channel/hls/' + channel + '.m3u8');
  const params = {
    acmb: 'e30=',
    allow_source: 'true',
    allow_audio_only: 'true',
    fast_bread: 'true',
    p: String(Math.floor(Math.random() * 1e7)),
    play_session_id: randomHex(16),
    player_backend: 'mediaplayer',
    playlist_include_framerate: 'true',
    reassignments_supported: 'true',
    supported_codecs: codecs,
    transcode_mode: 'cbr_v1',
    cdm: 'wv',
    sig: tok.signature,
    token: tok.value,
  };
  for (const k of Object.keys(params)) u.searchParams.set(k, params[k]);
  const resp = await fetch(u.toString(), { signal });
  if (resp.status === 404) return reply(404, 'chaîne hors ligne');
  if (!resp.ok) throw new Error('usher HTTP ' + resp.status);
  const text = await resp.text();
  if (!text.startsWith('#EXTM3U')) throw new Error('réponse usher inattendue');
  return reply(200, text, 'application/vnd.apple.mpegurl');
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'GET') return reply(405, 'méthode non prise en charge');
    const path = new URL(request.url).pathname;
    const m = /^\/playlist\/([^/]+)$/.exec(path);
    if (!m) return reply(404, 'introuvable');
    let inner;
    try { inner = decodeURIComponent(m[1]); } catch (e) { return reply(400, 'chemin invalide'); }
    const im = /^([a-zA-Z0-9_]{1,25})\.m3u8(?:\?(.*))?$/.exec(inner);
    if (!im) return reply(400, 'chaîne invalide');
    const channel = im[1].toLowerCase();
    let codecs = new URLSearchParams(im[2] || '').get('supported_codecs');
    if (!codecs || !/^[a-z0-9.,]{1,40}$/i.test(codecs)) codecs = 'h264';

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      return await master(channel, codecs, ctrl.signal);
    } catch (e) {
      return reply(502, 'Twitch : ' + (ctrl.signal.aborted ? 'pas de réponse' : (e && e.message) || 'erreur'));
    } finally {
      clearTimeout(timer);
    }
  },
};
