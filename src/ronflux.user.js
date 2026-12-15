// ==UserScript==
// @name         Ronflux
// @namespace    ronflux
// @version      1.2.2
// @description  Bloque les publicités vidéo (pre-roll et mid-roll) des lives Twitch en basculant sur un flux de secours sans pub.
// @author       Ronflux
// @match        *://*.twitch.tv/*
// @run-at       document-start
// @inject-into  page
// @grant        none
// ==/UserScript==

/*
 * Ronflux : cœur partagé (userscript Tampermonkey/Violentmonkey + extension de navigateur)
 *
 * Comment ça marche
 * -----------------
 * Twitch n'affiche pas ses pubs vidéo via un lecteur séparé : elles sont « cousues » (stitched)
 * directement dans la playlist HLS du live. On ne peut donc pas les bloquer par domaine.
 *
 * Le lecteur Twitch tourne dans un Web Worker. Ce script :
 *   0. demande le flux principal avec le type de lecteur « highlighter » (pas de pre-roll) au lieu de
 *      « site », en réécrivant la requête GraphQL PlaybackAccessToken de la page ;
 *   1. remplace window.Worker pour envelopper le worker du lecteur et y injecter un hook sur fetch() ;
 *   2. dans le worker, lit chaque playlist .m3u8 ; si elle contient des marqueurs de pub
 *      (#EXT-X-DATERANGE ... CLASS="twitch-stitched-ad"), il demande un jeton d'accès pour un autre
 *      « playerType » (embed, autoplay, picture-by-picture…) qui ne reçoit pas de pub, récupère la
 *      playlist correspondante à la même qualité et la renvoie au lecteur à la place ;
 *   3. à la fin de la pub, revient au flux d'origine, renuméroté comme le flux de secours, et,
 *      après un mid-roll, recharge le lecteur pour resynchroniser (jamais après un pre-roll : le
 *      rechargement en ferait servir un autre) ;
 *   4. si aucun flux de secours n'est trouvé, masque le lecteur et coupe le son le temps de la pub.
 *
 * Tout est configurable dans CONFIG ci-dessous. Journal dans la console (F12), préfixe [Ronflux].
 * API de diagnostic : window.__ronflux
 */
(function () {
  'use strict';

  const VERSION = '1.2.2';
  const TAG = '[Ronflux]';

  // ---------------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------------
  const CONFIG = {
    // Journal détaillé dans la console. Les événements importants sont toujours affichés.
    debug: false,

    // Petite notification dans le lecteur quand une pub est bloquée.
    showNotifications: true,

    // Si aucun flux de secours sans pub n'est trouvé : masquer le lecteur et couper le son
    // le temps de la pub (au lieu de la regarder).
    hidePlayerOnUnblockedAd: true,

    // Recharger le lecteur à la fin d'un mid-roll pendant lequel un flux de secours a servi,
    // pour resynchroniser la lecture : 'always' | 'quality-changed' | 'never'. Jamais après un
    // pre-roll (voir maybeReloadAfterAd).
    reloadPlayerAfterAd: 'always',

    // Délai minimal entre deux rechargements automatiques du lecteur (évite les boucles).
    minReloadIntervalMs: 45000,

    // Nouvelle recherche de flux de secours après ce délai si toutes les tentatives ont échoué.
    retryIntervalMs: 10000,

    // Client-ID public du site web Twitch (requêtes GraphQL).
    clientId: 'kimne78kx3ncx6brgo4mv6wki5h1ko',

    // Type de lecteur demandé pour le flux PRINCIPAL à la place de « site » (jeton d'accès du
    // lecteur de la page de chaîne). Twitch ne sert pas de pre-roll au type « highlighter »
    // (constaté 2026-12-07 ; « popout », utilisé jusque-là, en reçoit un depuis), ce qui évite la
    // plupart des pubs sans même avoir à basculer de flux ; les mid-rolls restent traités par le
    // flux de secours. null pour désactiver.
    forceMainPlayerType: 'highlighter',

    // Types de lecteur essayés, dans l'ordre, pour obtenir un flux sans pub.
    // Twitch change régulièrement lesquels reçoivent des pubs : réordonner / compléter si besoin.
    // Le dernier type qui a fonctionné sur une chaîne est automatiquement réessayé en premier
    // (pendant un pre-roll ; pendant un mid-roll, la rediffusion passe avant, voir vodFallback).
    // État constaté le 2026-10-03 : popout, frontpage, site/android, site/ios → pas de pre-roll,
    // toutes qualités ; embed → sans pub sur certaines chaînes, pre-roll sur d'autres ;
    // autoplay → pas de pub mais 360p max ; picture-by-picture et thunderdome → pre-roll servi
    // (gardés en dernier recours).
    // État constaté le 2026-12-07, sans session : sur les chaînes qui servent un pre-roll, tous
    // ces types le reçoivent, sauf « highlighter » (toutes qualités, toutes plateformes) ;
    // « autoplay » et « picture-by-picture » hors web restent sans pub mais en basse qualité.
    // Chaque type est d'abord demandé sans la session Twitch de l'utilisateur, puis avec (voir
    // findBackup) : avec la session, presque tous reçoivent la pub (constaté 2026-12-05).
    backupPlayerTypes: [
      { playerType: 'highlighter', platform: 'web' },
      { playerType: 'popout', platform: 'web' },
      { playerType: 'frontpage', platform: 'web' },
      { playerType: 'site', platform: 'android' },
      { playerType: 'site', platform: 'ios' },
      { playerType: 'embed', platform: 'web' },
      { playerType: 'autoplay', platform: 'web' },
      { playerType: 'picture-by-picture', platform: 'web' },
      { playerType: 'thunderdome', platform: 'web' },
    ],

    // Pendant un mid-roll (en premier), et pendant un pre-roll quand toutes les sessions de la
    // chaîne ont la pub (voir LOCK_AFTER) : la rediffusion que Twitch enregistre pendant le live. Elle n'a pas de pub et suit le live à une dizaine de
    // secondes (constaté 2026-12-15) ; ses derniers segments forment le flux de secours. Sans
    // rediffusion (chaîne qui ne les garde pas), les proxys ci-dessous. false pour désactiver.
    vodFallback: true,

    // Dernier recours : proxys publics qui demandent la playlist maîtresse à Twitch depuis leur
    // propre IP et leur pays (API TTV.LOL : luminous-ttv, TTV LOL PRO). Ils reçoivent aussi la
    // pub sur les grandes chaînes pendant une pause publicitaire (constaté 2026-12-15). Le proxy
    // reçoit le nom de la chaîne et voit l'adresse IP, rien d'autre (ni cookie, ni en-tête, ni
    // référent) ; sa réponse n'est acceptée que si elle ne mène qu'à Twitch, d'où vient toujours
    // la vidéo. Essayés dans l'ordre ; [] pour ne jamais les utiliser.
    playlistProxies: ['https://eu.luminous.dev', 'https://eu2.luminous.dev', 'https://lb-as.cdn-perfprod.com'],

    // Délai maximal d'une réponse de proxy, au-delà duquel on passe au suivant.
    proxyTimeoutMs: 5000,
  };

  if (window.__ronflux) {
    console.info(TAG, 'déjà installé (userscript + extension ?), cette instance se désactive.');
    return;
  }

  const log = (...a) => { if (CONFIG.debug) console.log(TAG, ...a); };
  const info = (...a) => console.info(TAG, ...a);
  const warn = (...a) => console.warn(TAG, ...a);

  // ===========================================================================
  // Code exécuté DANS le worker du lecteur.
  // Il est sérialisé avec toString() : il doit rester autonome (aucune référence
  // à une variable extérieure, tout passe par `cfg`).
  // ===========================================================================
  function workerMain(cfg) {
    'use strict';
    const TAG = '[Ronflux:worker]';
    const realFetch = self.fetch.bind(self);
    const AD_RE = /stitched-ad|twitch-ad-quartile|x-tv-twitch-ad/i;
    const MIDROLL_RE = /midroll/i;

    const state = {
      headers: Object.assign({}, cfg.headers),
      usherUrl: null,          // dernière playlist maîtresse (codecs à reprendre)
      streams: [],             // lecteurs de ce worker, du plus ancien au plus récent (voir newStream)
      lastGoodType: new Map(), // chaîne -> dernier candidat sans pub ({ type, session })
      vodCache: new Map(),     // chaîne -> { at, qualities, none, pending } (voir refreshVod)
      warnedNoMaster: false,   // avertissement « pub sans playlist maîtresse » déjà émis
    };

    // Un lecteur : une playlist maîtresse et ses playlists média. Pendant un mid-roll, Twitch
    // ouvre dans le même worker un second lecteur, réduit (picture-by-picture, 360p et 160p) ;
    // avec un état commun, sa playlist maîtresse remettait à zéro la numérotation du lecteur
    // principal, et ses playlists sans pub terminaient la pub de l'autre : image figée jusqu'à
    // la fin de la pub, ou au-delà (constaté 2026-12-15).
    function newStream(channel, url, qualities) {
      return {
        channel,
        usherUrl: url,
        qualities,
        byUrl: new Map(qualities.map((q) => [q.url, q])), // url de playlist média -> qualité
        // Lecteur secondaire : ses pubs sont bloquées, mais la page n'en est pas prévenue (pas
        // de masque ni de rechargement pour le lecteur principal).
        secondary: playerTypeOf(url) === 'picture-by-picture',
        ad: null,                // pub en cours
        usedAt: Date.now(),      // dernière playlist (maîtresse ou média) de ce lecteur
        servedBackup: false,     // le lecteur a reçu un flux de secours depuis la playlist maîtresse
        lastSeq: -1,             // numéro du dernier segment donné au lecteur
        lastSource: null,        // 'live' (sessions Twitch) ou 'vod' : origine des derniers segments
        discAt: [],              // numéros des segments qui suivent un changement d'origine
        liveOffset: 0,           // décalage des numéros du live depuis un retour de la rediffusion
        liveFloor: 0,            // premier numéro d'origine du live donné au lecteur depuis ce retour
      };
    }

    function playerTypeOf(usherUrl) {
      try {
        const tok = JSON.parse(new URL(usherUrl).searchParams.get('token') || '{}');
        return tok && typeof tok.player_type === 'string' ? tok.player_type : null;
      } catch (e) {
        return null;
      }
    }

    // Lecteur d'une playlist média : celui dont la playlist maîtresse la liste, sinon le plus
    // récent.
    function streamFor(url) {
      for (let i = state.streams.length - 1; i >= 0; i--) {
        if (state.streams[i].byUrl.has(url)) return state.streams[i];
      }
      return state.streams.length ? state.streams[state.streams.length - 1] : null;
    }

    const log = (...a) => { if (cfg.debug) console.log(TAG, ...a); };
    const info = (...a) => console.info(TAG, ...a);
    const warn = (...a) => console.warn(TAG, ...a);
    const post = (msg) => { try { self.postMessage(msg); } catch (e) { /* ignoré */ } };

    self.addEventListener('message', (ev) => {
      const d = ev.data;
      if (!d || typeof d.key !== 'string') return;
      if (d.key === 'RONFLUX_HEADERS' && d.headers) Object.assign(state.headers, d.headers);
      else if (d.key === 'RONFLUX_CONFIG' && d.config) Object.assign(cfg, d.config);
    });

    // --- Analyse des playlists -----------------------------------------------

    function parseAttrs(s) {
      const out = {};
      const re = /([A-Za-z0-9-]+)=(?:"([^"]*)"|([^,]*))/g;
      let m;
      while ((m = re.exec(s)) !== null) out[m[1].toUpperCase()] = m[2] !== undefined ? m[2] : m[3];
      return out;
    }

    function parseMaster(text) {
      const qualities = [];
      let media = null;
      let inf = null;
      for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith('#EXT-X-MEDIA:')) { media = parseAttrs(line.slice(13)); continue; }
        if (line.startsWith('#EXT-X-STREAM-INF:')) { inf = parseAttrs(line.slice(18)); continue; }
        if (line.startsWith('#')) continue;
        if (inf) {
          const res = String(inf.RESOLUTION || '0x0').split('x');
          const width = parseInt(res[0], 10) || 0;
          const height = parseInt(res[1], 10) || 0;
          const fps = Math.round(parseFloat(inf['FRAME-RATE'] || '0')) || 0;
          qualities.push({
            // Ancien format : NAME du #EXT-X-MEDIA ("1080p60 (source)").
            // Format du lecteur IVS (2026) : IVS-NAME / STABLE-VARIANT-ID ("1080p60") sur le #EXT-X-STREAM-INF.
            name: (media && media.NAME) || inf['IVS-NAME'] || inf['STABLE-VARIANT-ID'] || inf.VIDEO ||
              (height ? height + 'p' + (fps || '') : 'audio_only'),
            groupId: (media && media['GROUP-ID']) || inf.VIDEO || inf['STABLE-VARIANT-ID'] || '',
            width,
            height,
            fps,
            bandwidth: parseInt(inf.BANDWIDTH || '0', 10) || 0,
            url: line,
          });
        }
        media = null;
        inf = null;
      }
      return qualities;
    }

    function normName(n) { return String(n || '').replace(/\s*\(source\)\s*/i, '').trim().toLowerCase(); }

    // Choisit dans `list` la qualité la plus proche de `want` (même nom, sinon même
    // résolution/fps, sinon la plus haute inférieure ou égale, sinon la meilleure).
    function pickQuality(list, want) {
      if (!list.length) return null;
      if (want) {
        let q = list.find((x) => normName(x.name) === normName(want.name));
        if (q) return q;
        q = list.find((x) => x.height === want.height && x.fps === want.fps);
        if (q) return q;
        const lower = list
          .filter((x) => x.height && want.height && x.height <= want.height)
          .sort((a, b) => b.height - a.height || b.fps - a.fps);
        if (lower.length) return lower[0];
      }
      return list.slice().sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)[0];
    }

    // --- Flux de secours -------------------------------------------------------

    function isAuthHeader(name) { return /^authorization$/i.test(name); }
    function hasSession() { return Object.keys(state.headers).some((k) => isAuthHeader(k) && state.headers[k]); }

    // withSession : avec l'en-tête Authorization de l'utilisateur connecté. Sans lui, la demande
    // est celle d'un visiteur anonyme (mêmes Client-ID, Device-Id…).
    function gqlHeaders(withSession) {
      const headers = Object.assign(
        { 'Client-ID': cfg.clientId, 'Content-Type': 'text/plain;charset=UTF-8' },
        state.headers
      );
      if (!withSession) for (const k of Object.keys(headers)) if (isAuthHeader(k)) delete headers[k];
      return headers;
    }

    async function getAccessToken(channel, type, withSession, vodId) {
      const headers = gqlHeaders(withSession);
      const body = JSON.stringify({
        operationName: 'PlaybackAccessToken_Template',
        query:
          'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!, $platform: String!) {' +
          '  streamPlaybackAccessToken(channelName: $login, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) {    value    signature    __typename  }' +
          '  videoPlaybackAccessToken(id: $vodID, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) {    value    signature    __typename  }}',
        variables: {
          isLive: !vodId,
          login: vodId ? '' : channel,
          isVod: !!vodId,
          vodID: vodId || '',
          playerType: type.playerType,
          platform: type.platform,
        },
      });
      const resp = await realFetch('https://gql.twitch.tv/gql', { method: 'POST', headers, body });
      if (!resp.ok) throw new Error('GQL HTTP ' + resp.status);
      const json = await resp.json();
      const tok = json && json.data && (vodId ? json.data.videoPlaybackAccessToken : json.data.streamPlaybackAccessToken);
      if (!tok || !tok.value || !tok.signature) {
        throw new Error('GQL sans jeton : ' + JSON.stringify((json && json.errors) || json).slice(0, 200));
      }
      return tok;
    }

    // Récupère, pour un type de lecteur donné, la playlist média de la qualité la plus proche
    // de `want`. On réutilise l'URL usher d'origine (mêmes codecs/paramètres), seuls le
    // jeton et la signature changent.
    function randomHex(bytes) {
      const arr = new Uint8Array(bytes);
      (self.crypto || {}).getRandomValues ? self.crypto.getRandomValues(arr) : arr.forEach((_, i) => { arr[i] = Math.floor(Math.random() * 256); });
      return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
    }

    async function tryType(ad, candidate, want) {
      const type = candidate.type;
      const tok = await getAccessToken(ad.channel, type, candidate.session);
      const u = new URL(ad.stream.usherUrl);
      u.searchParams.set('sig', tok.signature);
      u.searchParams.set('token', tok.value);
      // Nouvelle session de lecture pour ne pas hériter de la décision publicitaire de la session d'origine.
      u.searchParams.set('p', String(Math.floor(Math.random() * 1e7)));
      if (u.searchParams.has('play_session_id')) u.searchParams.set('play_session_id', randomHex(16));
      const mResp = await realFetch(u.toString());
      if (!mResp.ok) throw new Error('usher HTTP ' + mResp.status);
      return fromMaster(type, await mResp.text(), want);
    }

    // --- Proxy de playlist (cfg.playlistProxies) -------------------------------

    // Adresse servie par Twitch : https, sur ttvnw.net (playlists média et segments).
    function isTwitchUrl(s) {
      try {
        const u = new URL(s);
        return u.protocol === 'https:' && (u.hostname === 'ttvnw.net' || u.hostname.endsWith('.ttvnw.net'));
      } catch (e) {
        return false;
      }
    }

    // Une playlist maîtresse de proxy n'est acceptée que si chacune de ses adresses (lignes et
    // attributs URI="…") mène à Twitch : un proxy malveillant ne peut ni servir sa propre vidéo
    // ni faire appeler un autre serveur par le lecteur.
    function isTwitchOnlyMaster(text) {
      if (!/^#EXTM3U/.test(text)) return false;
      for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        if (!line.startsWith('#')) { if (!isTwitchUrl(line)) return false; continue; }
        const re = /URI="([^"]*)"/g;
        let m;
        while ((m = re.exec(line)) !== null) if (!isTwitchUrl(m[1])) return false;
      }
      return true;
    }

    // Lecture du proxy sans rien qui identifie l'utilisateur auprès de lui (ni cookie, ni
    // référent, ni en-tête : requête simple, sans pré-vérification CORS), bornée dans le temps et
    // en taille.
    function proxyText(url) {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      let timer = null;
      const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          if (ctrl) ctrl.abort();
          reject(new Error('pas de réponse en ' + Math.round(cfg.proxyTimeoutMs / 1000) + ' s'));
        }, cfg.proxyTimeoutMs);
      });
      const req = realFetch(url, {
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        redirect: 'error',
        signal: ctrl ? ctrl.signal : undefined,
      }).then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      }).then((t) => {
        if (t.length > 65536) throw new Error('réponse trop longue');
        return t;
      });
      return Promise.race([req, timeout]).finally(() => clearTimeout(timer));
    }

    // Codecs demandés par le lecteur à usher, à reprendre pour tout autre flux.
    function usherCodecs() {
      let codecs = null;
      try { codecs = new URL(state.usherUrl).searchParams.get('supported_codecs'); } catch (e) { /* ignoré */ }
      return codecs && /^[a-z0-9.,]{1,40}$/i.test(codecs) ? codecs : 'h264';
    }

    async function tryProxy(channel, candidate, want) {
      // Nom de chaîne Twitch : lettres, chiffres et « _ ». Rien d'autre ne part vers le proxy.
      if (!/^[a-z0-9_]{1,25}$/.test(channel)) throw new Error('nom de chaîne inattendu');
      const query = 'platform=web&allow_source=true&allow_audio_only=true&fast_bread=true&supported_codecs=' + usherCodecs();
      // API TTV.LOL : /playlist/<chaîne>.m3u8?<paramètres usher>, encodé d'un bloc.
      const url = candidate.proxy + '/playlist/' + encodeURIComponent(channel + '.m3u8?' + query);
      const master = await proxyText(url);
      if (!isTwitchOnlyMaster(master)) throw new Error('réponse refusée (adresse hors de Twitch)');
      return fromMaster(candidate.type, master, want);
    }

    // Qualité la plus proche de `want` dans une playlist maîtresse, et sa playlist média lue
    // directement chez Twitch.
    async function fromMaster(type, masterText, want) {
      const qualities = parseMaster(masterText);
      const q = pickQuality(qualities, want);
      if (!q) throw new Error('aucune qualité dans la playlist maîtresse');
      const pResp = await realFetch(q.url);
      if (!pResp.ok) throw new Error('playlist média HTTP ' + pResp.status);
      const text = await pResp.text();
      return { type, quality: q, text, hasAd: AD_RE.test(text) };
    }

    // --- Rediffusion en cours d'enregistrement (cfg.vodFallback) -----------------
    // Pendant une pause publicitaire, toutes les sessions de la chaîne reçoivent la pub, quels que
    // soient le type de lecteur, leur âge et l'adresse IP (constaté 2026-12-15 : mid-rolls
    // simultanés dans 24 sessions suivies ; pre-roll à tout nouveau spectateur des grandes chaînes
    // par périodes, depuis le PC, un VPS, Cloudflare et les proxys). La rediffusion, elle, n'a pas
    // de pub : le lecteur reçoit ses derniers segments comme s'ils étaient le live.

    const VOD_WINDOW = 3; // segments de rediffusion (10 s chacun) donnés à un lecteur qui démarre
    const VOD_KEEP = 6;   // au plus, tant que le premier donné pendant cette pub y reste

    async function recordingVodId(channel) {
      const resp = await realFetch('https://gql.twitch.tv/gql', {
        method: 'POST',
        headers: gqlHeaders(false),
        body: JSON.stringify({
          query: 'query($login: String!) { user(login: $login) { videos(first: 1, type: ARCHIVE, sort: TIME) { edges { node { id status } } } } }',
          variables: { login: channel },
        }),
      });
      if (!resp.ok) throw new Error('GQL HTTP ' + resp.status);
      const json = await resp.json();
      const user = json && json.data && json.data.user;
      const edge = user && user.videos && user.videos.edges && user.videos.edges[0];
      const node = edge && edge.node;
      return node && node.status === 'RECORDING' && /^\d+$/.test(String(node.id)) ? String(node.id) : null;
    }

    // Playlist média de la rediffusion réécrite en live : ses derniers segments (voir VOD_WINDOW
    // et VOD_KEEP), en adresses absolues, numérotés à la suite de ce que le lecteur a déjà reçu
    // (un numéro plus petit serait pris pour un segment déjà lu). Après la pub, le flux d'origine
    // repart avec les numéros du live (toLiveSequence), plus grands : le lecteur avance sans rien
    // relire.
    async function vodText(ad, url) {
      const resp = await realFetch(url);
      if (!resp.ok) throw new Error('rediffusion HTTP ' + resp.status);
      const text = await resp.text();
      if (!/^#EXTM3U/.test(text)) throw new Error('rediffusion illisible');
      if (AD_RE.test(text)) return { text, hasAd: true };
      // Rediffusion terminée (nouvelle diffusion depuis) : chercher la nouvelle.
      if (/^#EXT-X-ENDLIST/m.test(text)) {
        const entry = state.vodCache.get(ad.channel);
        if (entry && entry.qualities && entry.qualities.some((q) => q.url === url)) entry.qualities = null;
        throw new Error('rediffusion terminée');
      }
      const seqMatch = text.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)\s*$/m);
      const start = seqMatch ? parseInt(seqMatch[1], 10) : 0;
      let map = null;
      let dur = null;
      const segs = [];
      for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith('#EXT-X-MAP:')) {
          const a = parseAttrs(line.slice(11));
          if (a.URI) map = new URL(a.URI, url).href;
          continue;
        }
        if (line.startsWith('#EXTINF:')) { dur = parseFloat(line.slice(8)) || 10; continue; }
        if (line.startsWith('#')) continue;
        if (dur != null) { segs.push({ dur, url: new URL(line, url).href, index: start + segs.length }); dur = null; }
      }
      if (!segs.length) throw new Error('rediffusion vide');
      const lastIndex = segs[segs.length - 1].index;
      if (ad.vodOffset == null) {
        // Lecteur déjà lancé (mid-roll) : il lit la suite sans sauter, donc depuis le premier
        // segment donné. Commencer au plus récent le garde à moins de dix secondes du bout de
        // la rediffusion ; avec les trois derniers, il finissait la pub une quarantaine de
        // secondes en retard, et les premiers segments du live, qui portent la discontinuité,
        // sortaient de la playlist avant qu'il les atteigne : image figée après la pub
        // (constaté 2026-12-15).
        const first = ad.stream.lastSeq >= 0 ? 1 : VOD_WINDOW;
        ad.vodFirst = segs[Math.max(0, segs.length - first)].index;
        ad.vodOffset = ad.stream.lastSeq + 1 - ad.vodFirst;
      }
      // Le premier segment donné reste dans la fenêtre (jusqu'à VOD_KEEP segments) : il porte le
      // #EXT-X-DISCONTINUITY. Sorti trop tôt (la rediffusion avance d'un segment juste après le
      // passage), le lecteur ne voyait plus la balise, ne recalait pas l'horloge et restait figé
      // jusqu'à la fin de la pub (constaté 2026-12-15).
      const from = Math.max(ad.vodFirst, lastIndex - VOD_KEEP + 1);
      const tail = segs.filter((x) => x.index >= from);
      const target = Math.ceil(Math.max.apply(null, tail.map((x) => x.dur)));
      const out = ['#EXTM3U', '#EXT-X-VERSION:' + (map ? 6 : 3), '#EXT-X-TARGETDURATION:' + target,
        '#EXT-X-MEDIA-SEQUENCE:' + (tail[0].index + ad.vodOffset)];
      if (map) out.push('#EXT-X-MAP:URI="' + map + '"');
      for (const x of tail) out.push('#EXTINF:' + x.dur.toFixed(3) + ',live', x.url);
      return { text: out.join('\n') + '\n', hasAd: false };
    }

    // Qualités de la rediffusion en cours d'enregistrement de la chaîne, préparées dès la
    // playlist maîtresse du live (voir onMaster) : au début d'un mid-roll, le lecteur n'a que deux
    // secondes d'avance, et trois requêtes de plus le laissaient se figer une dizaine de secondes
    // (constaté 2026-12-15). Ses playlists média ne portent pas de jeton. La dernière liste connue
    // sert toujours tout de suite ; elle est rafraîchie en arrière-plan, hors pub (keepVodFresh),
    // après VOD_CACHE_MS. « Pas de rediffusion » n'est retenu que si Twitch le dit, pendant
    // VOD_NONE_MS ; après une erreur, nouvel essai au plus tôt VOD_RETRY_MS plus tard hors pub,
    // et à chaque recherche de secours pendant une pub.
    const VOD_CACHE_MS = 20 * 60 * 1000;
    const VOD_NONE_MS = 3 * 60 * 1000;
    const VOD_RETRY_MS = 60 * 1000;

    async function loadVodQualities(channel) {
      const id = await recordingVodId(channel);
      if (!id) return null;
      const tok = await getAccessToken(channel, { playerType: 'site', platform: 'web' }, false, id);
      const u = new URL('https://usher.ttvnw.net/vod/' + id + '.m3u8');
      u.searchParams.set('allow_source', 'true');
      u.searchParams.set('supported_codecs', usherCodecs());
      u.searchParams.set('p', String(Math.floor(Math.random() * 1e7)));
      u.searchParams.set('sig', tok.signature);
      u.searchParams.set('token', tok.value);
      const mResp = await realFetch(u.toString());
      if (!mResp.ok) throw new Error('usher rediffusion HTTP ' + mResp.status);
      const qualities = parseMaster(await mResp.text());
      if (!qualities.length) throw new Error('aucune qualité dans la rediffusion');
      return qualities;
    }

    // Lance (ou rejoint) une recherche ; elle remplace la liste connue seulement si elle aboutit.
    function refreshVod(channel) {
      let entry = state.vodCache.get(channel);
      if (!entry) { entry = { at: 0, qualities: null, none: false, pending: null }; state.vodCache.set(channel, entry); }
      if (entry.pending) return entry.pending;
      entry.pending = loadVodQualities(channel).then((q) => {
        entry.at = Date.now();
        entry.qualities = q;
        entry.none = !q;
        entry.pending = null;
        return q;
      }, (e) => {
        log('rediffusion : échec,', e && e.message);
        entry.at = Date.now();
        entry.none = false; // inconnu : réessayé à la prochaine recherche de secours
        entry.pending = null;
        return entry.qualities;
      });
      return entry.pending;
    }

    function vodQualities(channel) {
      const entry = state.vodCache.get(channel);
      if (entry && entry.qualities) return Promise.resolve(entry.qualities);
      if (entry && entry.none && Date.now() - entry.at < VOD_NONE_MS) return Promise.resolve(null);
      return refreshVod(channel);
    }

    // Hors pub : rafraîchit la liste quand elle a vieilli, sans jamais retarder le lecteur.
    function keepVodFresh(channel) {
      if (!cfg.vodFallback || !channel) return;
      const entry = state.vodCache.get(channel);
      if (!entry) { refreshVod(channel); return; }
      if (entry.pending) return;
      const age = Date.now() - entry.at;
      if (age >= (entry.qualities ? VOD_CACHE_MS : entry.none ? VOD_NONE_MS : VOD_RETRY_MS)) refreshVod(channel);
    }

    async function tryVod(ad, candidate, want) {
      const qualities = await vodQualities(ad.channel);
      if (!qualities) throw new Error("pas de rediffusion en cours d'enregistrement");
      const q = pickQuality(qualities, want);
      if (!q) throw new Error('aucune qualité dans la rediffusion');
      // Numérotée à la suite de ce que le lecteur a déjà reçu, même quand elle est reprise après
      // un autre secours ou un masque pendant la même pub.
      ad.vodOffset = null;
      const res = await vodText(ad, q.url);
      return { type: candidate.type, quality: q, text: res.text, hasAd: res.hasAd };
    }

    function candidateKey(c) { return c.type.playerType + '/' + c.type.platform + (c.session ? ' (session)' : ''); }

    // Flux anonymes de Twitch qui ont reçu la pub au-delà desquels la chaîne est tenue pour
    // verrouillée. Pendant un mid-roll, et pendant les fenêtres (environ 17 min) où Twitch donne
    // un pre-roll à chaque nouvelle session d'une chaîne, toute session la reçoit, quels que
    // soient le type de lecteur, la session de l'utilisateur et l'adresse IP (constaté
    // 2026-12-15, depuis un VPS et Cloudflare aussi). Les types suivants ne feraient que servir
    // d'autres pubs : restent la rediffusion en cours d'enregistrement, puis les proxys.
    const LOCK_AFTER = 2;

    // Candidats : chaque type de lecteur sans la session de l'utilisateur, puis avec. Connecté,
    // Twitch sert la pub sur presque tous les types (constaté 2026-12-05 : popout, frontpage,
    // site/android, site/ios, embed…), alors qu'un visiteur anonyme les reçoit sans pub. La
    // session reste en dernier recours (chaîne réservée aux abonnés, jeton anonyme refusé).
    async function findBackup(ad, want) {
      const candidates = [];
      const add = (c) => { if (!candidates.some((x) => candidateKey(x) === candidateKey(c))) candidates.push(c); };
      // Mid-roll : toutes les sessions de la chaîne l'ont (constaté 2026-12-15), la rediffusion
      // passe en premier pour ne pas laisser le lecteur à court d'images.
      if (cfg.vodFallback && ad.isMidroll) add({ type: { playerType: 'vod', platform: 'web' }, vod: true, session: false });
      const last = state.lastGoodType.get(ad.channel);
      if (last) add(last);
      for (const type of cfg.backupPlayerTypes) add({ type, session: false });
      if (hasSession()) for (const type of cfg.backupPlayerTypes) add({ type, session: true });
      if (cfg.vodFallback) add({ type: { playerType: 'vod', platform: 'web' }, vod: true, session: false });
      // Proxys en tout dernier : seulement quand Twitch sert la pub à tous les types de lecteur.
      // Un proxy qui a servi sur cette chaîne revient en tête (lastGoodType) : il connaît déjà la
      // chaîne, et les types de lecteur viennent d'échouer sur elle.
      for (const server of cfg.playlistProxies || []) {
        let host = null;
        try { const u = new URL(server); if (u.protocol === 'https:') host = u.host; } catch (e) { /* ignoré */ }
        if (host) add({ type: { playerType: 'proxy', platform: host }, proxy: 'https://' + host, session: false });
      }

      let twitchAds = 0;
      for (const candidate of candidates) {
        const key = candidateKey(candidate);
        if (ad.tried.has(key)) continue;
        if (!candidate.proxy && !candidate.vod && twitchAds >= LOCK_AFTER) continue;
        ad.tried.add(key);
        try {
          const res = candidate.proxy ? await tryProxy(ad.channel, candidate, want)
            : candidate.vod ? await tryVod(ad, candidate, want)
            : await tryType(ad, candidate, want);
          if (res.hasAd) {
            log('flux', key, ': contient aussi une pub');
            if (!candidate.proxy && !candidate.vod && !candidate.session && ++twitchAds === LOCK_AFTER && !ad.lockNoted) {
              ad.lockNoted = true;
              info('pub dans toutes les sessions de', ad.channel, ': types de lecteur suivants ignorés');
            }
            continue;
          }
          info('pub ' + (ad.isMidroll ? 'mid-roll' : 'pre-roll') + ' bloquée → flux de secours', key, '(' + res.quality.name + ')');
          state.lastGoodType.set(ad.channel, candidate);
          ad.backup = { type: res.type, quality: res.quality, vod: !!candidate.vod };
          return res.text;
        } catch (e) {
          log('flux', key, ': échec,', e && e.message);
        }
      }
      return null;
    }

    // Prévient la page à chaque changement d'état de la pub en cours : flux de secours trouvé
    // (message « Pub bloquée ») ou aucun (masque). Un changement de type de secours en cours de
    // pub ne donne pas de second message.
    function notify(ad, found) {
      if (ad.stream.ad !== ad || ad.stream.secondary) return;
      const sig = found ? 'found' : 'none';
      if (ad.lastNotified === sig) return;
      ad.lastNotified = sig;
      post({
        key: 'RONFLUX_AD_STATE',
        active: true,
        channel: ad.channel,
        isMidroll: ad.isMidroll,
        backupFound: found,
        backupType: found ? ad.backup.type : null,
        backupQuality: found ? ad.backup.quality.name : null,
        originalQuality: ad.originalQuality ? ad.originalQuality.name : null,
      });
    }

    async function searchBackup(ad, want) {
      if (ad.backup && ad.backup.vod) {
        try {
          const res = await vodText(ad, ad.backup.quality.url);
          if (!res.hasAd) return res.text;
        } catch (e) {
          log('erreur rediffusion :', e && e.message);
        }
        ad.backup = null;
      }
      if (ad.backup) {
        try {
          const r = await realFetch(ad.backup.quality.url);
          if (r.ok) {
            const t = await r.text();
            if (!AD_RE.test(t)) return t;
            log('le flux de secours contient maintenant une pub, on en cherche un autre');
          }
        } catch (e) {
          log('erreur flux de secours :', e && e.message);
        }
        ad.backup = null;
      }
      if (ad.nextSearchAt && Date.now() < ad.nextSearchAt) return null;
      const text = await findBackup(ad, want);
      if (text != null) { notify(ad, true); return text; }
      ad.tried.clear();
      ad.nextSearchAt = Date.now() + cfg.retryIntervalMs;
      warn('aucun flux de secours sans pub trouvé, nouvel essai dans', Math.round(cfg.retryIntervalMs / 1000), 's');
      notify(ad, false);
      return null;
    }

    // Renvoie le texte d'une playlist sans pub pour la pub en cours, ou null. Les demandes
    // simultanées partagent la même recherche (ad.pending).
    function getBackupPlaylist(ad, want) {
      if (!ad.pending) {
        // ad.pending se vide dans .finally(), qui passe toujours après l'affectation ci-dessous.
        // Un `finally` dans la fonction async s'exécuterait avant elle quand la recherche se
        // termine sans aucun `await` (nouvel essai pas encore permis) : la promesse déjà
        // résolue à null resterait alors en cache jusqu'à la fin de la pub, sans plus aucune
        // recherche.
        const p = searchBackup(ad, want).finally(() => { if (ad.pending === p) ad.pending = null; });
        ad.pending = p;
      }
      return ad.pending;
    }

    // Termine la pub en cours et prévient la page, qui retire le masque et rend le son.
    // channelChanged : la pub est abandonnée parce que le lecteur est passé sur une autre
    // chaîne (navigation, raid) ; la page ne recharge pas alors le lecteur, qui démarre déjà.
    function endAd(st, channelChanged) {
      const ad = st.ad;
      if (!ad) return;
      st.ad = null;
      const qualityChanged = !!(
        ad.backup && ad.originalQuality &&
        (ad.backup.quality.height !== ad.originalQuality.height || ad.backup.quality.fps !== ad.originalQuality.fps)
      );
      const durationMs = Date.now() - ad.startedAt;
      if (channelChanged) info('changement de chaîne pendant la pub de', ad.channel, ': pub abandonnée');
      else info('fin de la pub après', Math.round(durationMs / 1000), 's' + (st.secondary ? ' (lecteur secondaire)' : ''));
      if (st.secondary) return;
      post({
        key: 'RONFLUX_AD_STATE',
        active: false,
        channel: ad.channel,
        isMidroll: ad.isMidroll,
        usedBackup: !!ad.backup,
        qualityChanged,
        channelChanged: !!channelChanged,
        durationMs,
      });
    }

    // --- Interception des playlists -------------------------------------------

    function onMaster(url, text) {
      try {
        // /api/channel/hls/<chaîne>.m3u8 (ancien) ou /api/v2/channel/hls/<chaîne>.m3u8 (usherV2,
        // activé compte par compte par Twitch) : seule la partie « /channel/hls/ » est stable.
        const m = url.match(/\/channel\/hls\/([^./?]+)\.m3u8/i);
        const channel = m ? decodeURIComponent(m[1]).toLowerCase() : null;
        if (!channel) { warn('playlist maîtresse non reconnue, pubs non bloquables :', url.split('?')[0]); return; }
        const st = newStream(channel, url, parseMaster(text));
        state.usherUrl = url;
        if (!st.secondary) {
          // Nouveau départ du lecteur principal : sa pub en cours le suit sur la même chaîne
          // (rechargement pendant la pub), et s'arrête sur une autre.
          for (const old of state.streams) {
            if (old.secondary || !old.ad) continue;
            if (old.channel !== channel) { endAd(old, true); continue; }
            if (!st.ad) { st.ad = old.ad; st.ad.stream = st; }
            old.ad = null;
          }
        }
        state.streams.push(st);
        // Au-delà de six, le lecteur lu depuis le plus longtemps sort : jamais le principal, lu
        // toutes les deux secondes, même après plusieurs mid-rolls sans nouvelle playlist
        // maîtresse.
        if (state.streams.length > 6) {
          let idle = 0;
          for (let i = 1; i < state.streams.length; i++) {
            if (state.streams[i].usedAt < state.streams[idle].usedAt) idle = i;
          }
          state.streams.splice(idle, 1);
        }
        log('playlist maîtresse', channel, st.qualities.map((q) => q.name), playerTypeOf(url) || '');
        keepVodFresh(channel);
      } catch (e) {
        warn('onMaster', e);
      }
    }

    async function handleMedia(input, init, url) {
      const resp = await realFetch(input, init);
      if (!resp.ok) return resp;
      const text = await resp.text();
      const wrap = (t) => new Response(t, { status: resp.status, statusText: resp.statusText, headers: resp.headers });

      const st = streamFor(url);
      if (st) st.usedAt = Date.now();
      if (!AD_RE.test(text)) {
        if (!st) return wrap(text);
        endAd(st, false);
        keepVodFresh(st.channel);
        return wrap(noteSeq(st, st.servedBackup ? toLiveSequence(text) : text, 'live'));
      }
      if (!st) {
        // Ne jamais laisser passer une pub en silence : sans playlist maîtresse connue, on ne peut
        // pas construire de flux de secours.
        if (!state.warnedNoMaster) {
          state.warnedNoMaster = true;
          warn('pub détectée mais aucune playlist maîtresse connue (URL usher non reconnue ?), pub non bloquée :', url.split('?')[0]);
        }
        return wrap(text);
      }

      const quality = st.byUrl.get(url) || null;
      if (!st.ad) {
        st.ad = {
          stream: st,
          channel: st.channel,
          startedAt: Date.now(),
          isMidroll: MIDROLL_RE.test(text),
          originalQuality: quality,
          backup: null,
          tried: new Set(),
          pending: null,
          nextSearchAt: 0,
          lastNotified: null,
        };
        info('pub détectée (' + (st.ad.isMidroll ? 'mid-roll' : 'pre-roll') + ')', quality ? quality.name : '',
          st.secondary ? '(lecteur secondaire)' : '');
      }
      const ad = st.ad;
      const backup = await getBackupPlaylist(ad, quality);
      // La pub a pu changer de lecteur pendant la recherche (rechargement) : les numéros
      // suivent celui qui la porte.
      const owner = ad.stream;
      if (backup != null) owner.servedBackup = true;
      const source = backup != null && ad.backup && ad.backup.vod ? 'vod' : 'live';
      return wrap(noteSeq(owner, backup != null ? backup : text, source));
    }

    // Retient le numéro du dernier segment donné au lecteur, et marque d'un
    // #EXT-X-DISCONTINUITY le premier segment qui suit un passage entre la rediffusion et le
    // live : leurs horodatages ne se suivent pas, et sans la balise le lecteur se fige une
    // dizaine de secondes après le changement (constaté 2026-12-15). La balise reste sur ce
    // segment tant qu'il est dans la playlist ; EXT-X-DISCONTINUITY-SEQUENCE compte celles qui en
    // sont sorties.
    //
    // Au retour de la rediffusion, seuls les LIVE_KEEP derniers segments du live sont donnés au
    // lecteur, numérotés à la suite immédiate de la rediffusion (liveOffset, gardé jusqu'à la
    // prochaine playlist maîtresse) ; les plus anciens sont retirés tant que leur numéro
    // d'origine est sous liveFloor. Sans la renumérotation, le lecteur voit un trou de plusieurs centaines de
    // segments et se fige une quinzaine de secondes. Avec toute la fenêtre (une trentaine de
    // secondes), il les mettait toutes en mémoire et restait autant en retard sur le live
    // (constaté 2026-12-15).
    const LIVE_KEEP = 3;

    function noteSeq(st, text, source) {
      const m = text.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)\s*$/m);
      if (!m) return text;
      if (!/^#EXTINF:/m.test(text)) return text;
      if (source === 'live') {
        const raw = parseInt(m[1], 10);
        if (st.lastSource === 'vod') {
          // Numéros d'origine : retirer d'abord, renuméroter ensuite, sans jamais passer par un
          // numéro négatif.
          const n = (text.match(/^#EXTINF:/gm) || []).length;
          st.liveFloor = raw + Math.max(0, n - LIVE_KEEP);
          st.liveOffset = st.lastSeq + 1 - st.liveFloor;
        }
        const drop = st.liveFloor - raw;
        if (drop > 0) text = dropLeadingSegments(text, drop);
        if (st.liveOffset) {
          text = text.replace(/^#EXT-X-MEDIA-SEQUENCE:(\d+)\s*$/m, (all, n) => '#EXT-X-MEDIA-SEQUENCE:' + (parseInt(n, 10) + st.liveOffset));
        }
      }
      const count = (text.match(/^#EXTINF:/gm) || []).length;
      if (!count) return text;
      const first = parseInt(text.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)\s*$/m)[1], 10);
      // Les segments annoncés d'avance (#EXT-X-TWITCH-PREFETCH) prennent, chez le lecteur, les
      // numéros qui suivent le dernier #EXTINF : la rediffusion doit commencer après eux. Sur ces
      // numéros, le lecteur sautait son premier segment, et la discontinuité avec lui, puis
      // restait figé (constaté 2026-12-15).
      const prefetch = (text.match(/^#EXT-X-TWITCH-PREFETCH:/gm) || []).length;
      const last = first + count - 1;
      if (st.lastSource && source !== st.lastSource && last > st.lastSeq) {
        st.discAt.push(Math.max(first, st.lastSeq + 1));
        if (st.discAt.length > 20) st.discAt.shift();
      }
      st.lastSource = source;
      st.lastSeq = Math.max(st.lastSeq, last + prefetch);
      if (!st.discAt.length) return text;
      const before = st.discAt.filter((n) => n < first).length;
      // La balise précède toutes celles du segment (#EXT-X-MAP, date…) : un nouveau
      // #EXT-X-MAP ne vaut qu'après elle.
      const out = [];
      let seq = first;
      let segStart = null;
      for (const line of text.split('\n')) {
        if (segStart === null && /^#EXT(INF:|-X-MAP:|-X-PROGRAM-DATE-TIME:|-X-DATERANGE:)/.test(line)) segStart = out.length;
        if (line.startsWith('#EXTINF:')) {
          if (st.discAt.indexOf(seq) !== -1) out.splice(segStart, 0, '#EXT-X-DISCONTINUITY');
          seq++;
        }
        out.push(line);
        if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) out.push('#EXT-X-DISCONTINUITY-SEQUENCE:' + before);
        if (line && !line.startsWith('#')) segStart = null;
      }
      return out.join('\n');
    }

    // Une session qui reçoit un pre-roll numérote ses segments à partir de 0, quand le flux de
    // secours suit la numérotation du live. Revenu sur le flux d'origine après la pub, le lecteur
    // attendrait des segments plus récents que ceux du secours (image figée, parfois plus d'une
    // minute). La session donne la correspondance avec le live dans #EXT-X-TWITCH-LIVE-SEQUENCE
    // (constaté 2026-11-11) : on la reprend comme numéro de séquence.
    // Retire les `count` premiers segments (#EXTINF, date et adresse ; les autres balises
    // restent) et avance #EXT-X-MEDIA-SEQUENCE d'autant.
    function dropLeadingSegments(text, count) {
      const out = [];
      let pending = [];
      let dropped = 0;
      for (const line of text.split('\n')) {
        if (dropped < count) {
          if (/^#EXT(INF:|-X-PROGRAM-DATE-TIME:)/.test(line)) { pending.push(line); continue; }
          if (line && !line.startsWith('#') && pending.length) { pending = []; dropped++; continue; }
        }
        out.push(line);
      }
      return out.join('\n').replace(/^#EXT-X-MEDIA-SEQUENCE:(\d+)\s*$/m, (all, n) => '#EXT-X-MEDIA-SEQUENCE:' + (parseInt(n, 10) + dropped));
    }

    function toLiveSequence(text) {
      const live = text.match(/^#EXT-X-TWITCH-LIVE-SEQUENCE:(\d+)\s*$/m);
      if (!live) return text;
      return text.replace(/^#EXT-X-MEDIA-SEQUENCE:\d+\s*$/m, '#EXT-X-MEDIA-SEQUENCE:' + live[1]);
    }

    // Playlist maîtresse : usher.ttvnw.net/api/channel/hls/<chaîne>.m3u8 (ancien lecteur)
    // ou usher.ttvnw.net/api/v2/channel/hls/<chaîne>.m3u8 (lecteur IVS, 2026).
    function isMasterPlaylistUrl(url) {
      return url.includes('usher.ttvnw.net') && /\/channel\/hls\//i.test(url);
    }

    // Playlist média : URL listée dans la playlist maîtresse, ou formes connues
    // (<cluster>.playlist.ttvnw.net/v1/playlist/… depuis 2026, video-weaver….m3u8 auparavant).
    function isMediaPlaylistUrl(url) {
      if (state.streams.some((st) => st.byUrl.has(url))) return true;
      if (url.includes('ttvnw.net') && /\/v1\/playlist\//i.test(url)) return true;
      return url.includes('video-weaver') && url.includes('.m3u8');
    }

    self.fetch = async function (input, init) {
      let url = '';
      try {
        url = typeof input === 'string' ? input : (input && input.url) || String(input);
      } catch (e) { /* ignoré */ }
      try {
        if (isMasterPlaylistUrl(url)) {
          const resp = await realFetch(input, init);
          if (!resp.ok) return resp;
          const text = await resp.text();
          onMaster(url, text);
          return new Response(text, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
        }
        if (isMediaPlaylistUrl(url)) {
          return await handleMedia(input, init, url);
        }
      } catch (e) {
        warn('erreur dans le hook fetch, requête relancée telle quelle :', e);
      }
      return realFetch(input, init);
    };

    info('hook installé dans le worker du lecteur');
  }

  // ===========================================================================
  // Côté page
  // ===========================================================================

  // --- En-têtes GraphQL (Authorization, Client-Integrity, Device-Id…) -----------
  // Capturées sur les requêtes gql.twitch.tv de la page et transmises aux workers,
  // pour que les demandes de jeton de secours ressemblent à celles du site.
  const WANTED_HEADERS = ['authorization', 'client-integrity', 'client-session-id', 'client-version', 'x-device-id', 'device-id'];
  const capturedHeaders = {};

  function cookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : null;
  }
  (function seedHeadersFromCookies() {
    try {
      const auth = cookie('auth-token');
      if (auth) capturedHeaders['authorization'] = 'OAuth ' + auth;
      const dev = cookie('unique_id');
      if (dev) capturedHeaders['x-device-id'] = dev;
    } catch (e) { /* ignoré */ }
  })();

  const workers = new Set();
  function broadcastHeaders() {
    for (const w of workers) {
      try { w.postMessage({ key: 'RONFLUX_HEADERS', headers: capturedHeaders }); } catch (e) { /* ignoré */ }
    }
  }

  // Réécrit la demande de jeton du lecteur principal (playerType « site ») vers
  // CONFIG.forceMainPlayerType. Renvoie le nouveau corps de requête, ou null si rien à changer.
  function rewriteMainTokenBody(body) {
    const want = CONFIG.forceMainPlayerType;
    if (!want || typeof body !== 'string' || !body.includes('PlaybackAccessToken')) return null;
    const json = JSON.parse(body);
    const entries = Array.isArray(json) ? json : [json];
    let replaced = null;
    for (const entry of entries) {
      const vars = entry && entry.variables;
      if (vars && vars.isLive !== false && vars.playerType === 'site' && vars.playerType !== want) {
        replaced = vars.playerType;
        vars.playerType = want;
      }
    }
    if (!replaced) return null;
    info('flux principal demandé en « ' + want + ' » au lieu de « ' + replaced + ' » (pas de pre-roll)');
    return JSON.stringify(json);
  }

  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.startsWith('https://gql.twitch.tv/')) {
        const h = new Headers((init && init.headers) || (input instanceof Request ? input.headers : undefined));
        let changed = false;
        for (const name of WANTED_HEADERS) {
          const v = h.get(name);
          if (v && capturedHeaders[name] !== v) { capturedHeaders[name] = v; changed = true; }
        }
        if (changed) broadcastHeaders();
        const body = rewriteMainTokenBody(init && init.body);
        if (body != null) return origFetch.call(this, input, Object.assign({}, init, { body }));
      }
    } catch (e) { /* ignoré */ }
    return origFetch.apply(this, arguments);
  };

  // --- Enveloppe du worker du lecteur ------------------------------------------

  function isTwitchWorkerUrl(u) {
    try {
      const parsed = new URL(u, location.href);
      let host = parsed.hostname;
      if (parsed.protocol === 'blob:') host = new URL(parsed.pathname).hostname;
      return /(^|\.)(twitch\.tv|twitchcdn\.net|jtvnw\.net|ttvnw\.net)$/i.test(host);
    } catch (e) {
      return false;
    }
  }

  function fetchSync(u) {
    const x = new XMLHttpRequest();
    x.open('GET', u, false);
    x.overrideMimeType('text/plain'); // évite que Firefox tente d'interpréter le code comme du XML
    x.send();
    if (x.status === 0 || (x.status >= 200 && x.status < 300)) return x.responseText;
    throw new Error('HTTP ' + x.status);
  }

  function workerConfig() {
    return {
      debug: CONFIG.debug,
      clientId: CONFIG.clientId,
      backupPlayerTypes: CONFIG.backupPlayerTypes,
      playlistProxies: CONFIG.playlistProxies,
      vodFallback: CONFIG.vodFallback,
      proxyTimeoutMs: CONFIG.proxyTimeoutMs,
      retryIntervalMs: CONFIG.retryIntervalMs,
      headers: capturedHeaders,
    };
  }

  let wrappedCount = 0; // workers enveloppés depuis le chargement, terminés compris
  const OrigWorker = window.Worker;
  window.Worker = class Worker extends OrigWorker {
    constructor(url, options) {
      const urlStr = String(url);
      let script = null;
      if (isTwitchWorkerUrl(urlStr)) {
        const isModule = !!(options && options.type === 'module');
        let original = null;
        try { original = fetchSync(urlStr); } catch (e) { log('lecture du script worker impossible, importScripts en secours :', e.message); }
        const prefix = '(' + workerMain.toString() + ')(' + JSON.stringify(workerConfig()) + ');\n';
        const body = original != null
          ? original
          : (isModule ? 'import ' + JSON.stringify(urlStr) + ';' : 'importScripts(' + JSON.stringify(urlStr) + ');');
        script = prefix + body;
      }
      if (script == null) { super(url, options); return; }
      const blobUrl = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
      super(blobUrl, options);
      workers.add(this);
      wrappedCount++;
      this.addEventListener('message', (ev) => onWorkerMessage(this, ev));
      info('worker Twitch enveloppé');
    }
    terminate() {
      workers.delete(this);
      // Un worker terminé pendant une pub n'enverra plus la fin de la pub : on retire nous-mêmes
      // le masque et la coupure du son qu'il avait demandés.
      setMasked(this, false);
      return super.terminate();
    }
  };

  // --- Interface : overlay, notifications, rechargement -------------------------

  const STYLE_ID = 'ronflux-style';
  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const s = document.createElement('style');
    s.id = STYLE_ID;
    s.textContent =
      '.ronflux-overlay{position:absolute;inset:0;z-index:2147483000;background:#0e0e10;color:#efeff1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;font:15px/1.4 Inter,Roobert,Helvetica,Arial,sans-serif;text-align:center;padding:16px}' +
      '.ronflux-overlay b{font-size:20px}' +
      '.ronflux-toast{position:absolute;left:12px;bottom:72px;z-index:2147483001;background:rgba(14,14,16,.92);color:#efeff1;padding:8px 12px;border-radius:6px;font:13px Inter,Roobert,Helvetica,Arial,sans-serif;pointer-events:none;box-shadow:0 2px 8px rgba(0,0,0,.4);opacity:0;transition:opacity .3s}' +
      '.ronflux-toast.ronflux-show{opacity:1}';
    (document.head || document.documentElement).appendChild(s);
  }

  function getPlayerContainer() {
    const video = document.querySelector('video');
    const c =
      document.querySelector('.video-player__container') ||
      document.querySelector('[data-a-target="video-player"]') ||
      (video && video.parentElement);
    if (c && getComputedStyle(c).position === 'static') c.style.position = 'relative';
    return c || null;
  }

  let overlayEl = null;
  let mutedByUs = false;
  function showOverlay() {
    ensureStyle();
    const c = getPlayerContainer();
    if (!c) return;
    if (!overlayEl) {
      overlayEl = document.createElement('div');
      overlayEl.className = 'ronflux-overlay';
      overlayEl.innerHTML = '<b>Pub masquée</b><span>Le live et le son reviennent à la fin de la pub.</span>';
    }
    if (overlayEl.parentElement !== c) c.appendChild(overlayEl);
    const video = document.querySelector('video');
    if (video && !video.muted) { video.muted = true; mutedByUs = true; }
  }
  function hideOverlay() {
    if (overlayEl && overlayEl.parentElement) overlayEl.parentElement.removeChild(overlayEl);
    if (mutedByUs) {
      const video = document.querySelector('video');
      if (video) video.muted = false;
      mutedByUs = false;
    }
  }

  // Workers dont la pub en cours n'a pas de flux de secours : le masque reste tant qu'il y en a un.
  const maskingWorkers = new Set();
  function setMasked(worker, masked) {
    if (masked) maskingWorkers.add(worker);
    else maskingWorkers.delete(worker);
    if (maskingWorkers.size > 0 && CONFIG.hidePlayerOnUnblockedAd) showOverlay();
    else hideOverlay();
  }

  let toastEl = null;
  let toastTimer = 0;
  function toast(text, durationMs) {
    if (!CONFIG.showNotifications) return;
    ensureStyle();
    const c = getPlayerContainer();
    if (!c) return;
    if (!toastEl) { toastEl = document.createElement('div'); toastEl.className = 'ronflux-toast'; }
    toastEl.textContent = text;
    if (toastEl.parentElement !== c) c.appendChild(toastEl);
    // Pas de requestAnimationFrame ici : le navigateur le suspend dans un onglet caché ou une
    // fenêtre recouverte, mais pas les minuteurs. Le masquage passait alors avant l'affichage et
    // le message restait à l'écran au retour sur l'onglet. Lire offsetWidth applique l'opacité 0
    // de départ, pour que la transition d'apparition joue quand même.
    void toastEl.offsetWidth;
    toastEl.classList.add('ronflux-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { if (toastEl) toastEl.classList.remove('ronflux-show'); }, durationMs || 4000);
  }

  function findReactRoot() {
    const el = document.querySelector('#root');
    if (!el) return null;
    if (el._reactRootContainer && el._reactRootContainer._internalRoot) return el._reactRootContainer._internalRoot.current;
    const key = Object.keys(el).find((k) => k.startsWith('__reactContainer'));
    return key ? el[key] : null;
  }

  function findReactNode(root, predicate) {
    const stack = [root];
    let n = 0;
    while (stack.length && n++ < 500000) {
      const fiber = stack.pop();
      if (!fiber) continue;
      try {
        if (fiber.stateNode && predicate(fiber.stateNode)) return fiber.stateNode;
      } catch (e) { /* ignoré */ }
      if (fiber.sibling) stack.push(fiber.sibling);
      if (fiber.child) stack.push(fiber.child);
    }
    return null;
  }

  // Recharge le lecteur via l'état React interne de Twitch (même mécanisme que le bouton
  // « qualité »). Si l'interne a changé, on se contente d'un avertissement.
  function reloadPlayer() {
    try {
      const root = findReactRoot();
      if (!root) { warn('racine React introuvable, lecteur non rechargé'); return false; }
      const playerState = findReactNode(root, (s) => typeof s.setSrc === 'function' && typeof s.setInitialPlaybackSettings === 'function');
      if (playerState) {
        playerState.setSrc({ isNewMediaPlayerInstance: true, refreshAccessToken: true });
        info('lecteur rechargé');
        return true;
      }
      warn('composant lecteur introuvable, lecteur non rechargé');
    } catch (e) {
      warn('rechargement du lecteur impossible :', e);
    }
    return false;
  }

  // Le rechargement demande un nouveau jeton, donc une nouvelle session de lecture, et Twitch
  // sert un pre-roll à chaque nouvelle session tant qu'aucune pub n'a été vue. Recharger après
  // un pre-roll en ferait servir un autre, sans fin, et le lecteur resterait sur le flux de
  // secours (360p) : on ne recharge pas après un pre-roll. Si un pre-roll suit l'un de nos
  // rechargements, cette page en reçoit un à chaque session : on ne recharge plus non plus après
  // un mid-roll.
  const PREROLL_AFTER_RELOAD_MS = 30000;
  let lastReloadAt = 0;
  let reloadBringsPreroll = false;
  function notePrerollAfterReload(d) {
    if (reloadBringsPreroll || d.isMidroll || !lastReloadAt) return;
    if (Date.now() - lastReloadAt > PREROLL_AFTER_RELOAD_MS) return;
    reloadBringsPreroll = true;
    info('pre-roll servi après le rechargement du lecteur : plus de rechargement après les pubs sur cette page');
  }
  function maybeReloadAfterAd(d) {
    const mode = CONFIG.reloadPlayerAfterAd;
    if (mode === 'never' || !d.usedBackup) return;
    if (mode === 'quality-changed' && !d.qualityChanged) return;
    if (!d.isMidroll) { log('pas de rechargement après un pre-roll'); return; }
    if (reloadBringsPreroll) { log('rechargement ignoré (il ferait servir un pre-roll)'); return; }
    const now = Date.now();
    if (now - lastReloadAt < CONFIG.minReloadIntervalMs) { log('rechargement ignoré (trop récent)'); return; }
    lastReloadAt = now;
    reloadPlayer();
  }

  // Le détail (type de pub, flux de secours, qualité) est dans la console du worker ; le lecteur
  // n'affiche qu'un message court.
  function onWorkerMessage(worker, ev) {
    const d = ev.data;
    if (!d || d.key !== 'RONFLUX_AD_STATE') return;
    if (d.active) notePrerollAfterReload(d);
    if (d.active && !d.backupFound) { setMasked(worker, true); return; }
    setMasked(worker, false);
    if (d.active) toast('Pub bloquée');
    else if (!d.channelChanged) maybeReloadAfterAd(d);
  }

  // --- Détection d'une injection trop tardive ----------------------------------
  // Twitch crée le worker du lecteur dans la première seconde du chargement. Si le lecteur
  // tourne alors qu'aucun worker n'a été enveloppé, le script s'est exécuté après : rien ne
  // peut être bloqué sur cette page. On le signale clairement (console + message dans le lecteur).
  (function watchLateInjection() {
    let checks = 0;
    const timer = setInterval(() => {
      if (wrappedCount > 0 || ++checks > 24) { clearInterval(timer); return; }
      const video = document.querySelector('video');
      if (!video || video.readyState === 0) return;
      clearInterval(timer);
      warn('le lecteur tourne mais aucun worker n’a été enveloppé : le script a été chargé trop tard. ' +
        'Avec Tampermonkey, choisir le mode d’injection « Instantané » (Paramètres), ou installer ' +
        'l’extension Ronflux à la place du userscript (voir le README).');
      toast('Ronflux s’est lancé trop tard. Rechargez la page pour bloquer les pubs.', 8000);
    }, 5000);
  })();

  // --- API de diagnostic --------------------------------------------------------
  window.__ronflux = {
    version: VERSION,
    config: CONFIG,
    get workerCount() { return workers.size; },
    get headers() { return Object.assign({}, capturedHeaders); },
    setDebug(v) {
      CONFIG.debug = !!v;
      for (const w of workers) { try { w.postMessage({ key: 'RONFLUX_CONFIG', config: { debug: CONFIG.debug } }); } catch (e) { /* ignoré */ } }
    },
    reloadPlayer,
  };

  info('v' + VERSION + ' chargé');
})();
