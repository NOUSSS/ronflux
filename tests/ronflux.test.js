'use strict';
// Jeu d'essai de Ronflux, sans dépendance :
//
//   node tests/ronflux.test.js
//
// VERBOSE=1 affiche les journaux de la page et du worker. Le banc d'essai est décrit dans
// tests/harness.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createEnv, uiTextProblems } = require('./harness');

const LIVE = (channel, type, quality = '1080p60') => ({ ad: false, channel, type, quality });
const AD = { ad: true };

function assertUiText(text) {
  assert.ok(text, 'aucun texte affiché');
  assert.deepEqual(uiTextProblems(text), [], 'texte affiché : ' + JSON.stringify(text));
}

test('pub bloquée : flux de secours pendant la pub, puis flux d’origine et rechargement du lecteur', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  assert.equal(player.global.__twitchWorkerLoaded, true, 'le code Twitch d’origine doit s’exécuter après workerMain');
  await player.loadChannel('chan1', { v2: true });

  env.net.adFor = (channel, type) => (type === 'main' ? 'midroll' : false);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'highlighter/web'));
  env.clock.runFrames();
  assert.equal(env.toast(), 'Pub bloquée');
  assertUiText(env.toast());
  assert.equal(env.overlay(), null);
  assert.equal(env.dom.video.muted, false);

  // Suite de la pub : même flux de secours, sans nouvelle demande de jeton ni second message.
  const tokens = env.net.count('gql');
  env.clock.advance(2000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'highlighter/web'));
  assert.equal(env.net.count('gql'), tokens);
  assert.equal(env.toastCount(), 1);

  // Fin de la pub : flux d'origine, lecteur rechargé une fois.
  env.net.adFor = () => false;
  assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
  assert.equal(env.dom.reloads.length, 1);
  env.clock.advance(4000);
  env.clock.runFrames();
  assert.equal(env.toast(), null);
  assert.deepEqual(env.warnings(), []);
});

test('utilisateur connecté : jeton de secours demandé sans sa session, avec en dernier recours', async () => {
  // Avec l'en-tête Authorization de l'utilisateur, Twitch sert la pub sur presque tous les
  // types de lecteur (constaté 2026-12-05) : le lecteur restait masqué pendant toute la pub.
  const env = createEnv({ cookie: 'auth-token=jeton-test; unique_id=appareil-test' });
  const player = env.startPlayer();
  await player.loadChannel('chan1', { v2: true });

  env.net.adFor = (channel, type) => (type === 'main' || type.endsWith('+session') ? 'midroll' : false);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'highlighter/web'));
  assert.deepEqual(env.net.log.filter((r) => r.kind === 'gql').map((r) => r.session), [false]);
  env.clock.runFrames();
  assert.equal(env.toast(), 'Pub bloquée');
  assert.equal(env.overlay(), null);

  // Nouvelle pub sur une chaîne qui refuse les jetons anonymes (réservée aux abonnés) : la
  // session sert en dernier recours.
  env.net.adFor = () => false;
  await player.poll();
  env.net.adFor = (channel, type) => (type === 'main' ? 'midroll' : false);
  env.net.refuseToken = (channel, type) => !type.endsWith('+session');
  assert.deepEqual(await player.poll(), LIVE('chan1', 'highlighter/web+session'));
  assert.equal(env.overlay(), null);
  assert.deepEqual(env.warnings(), []);
});

test('visiteur anonyme : pas de seconde série de jetons « avec session »', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1', { v2: true });
  env.net.adFor = () => 'midroll';
  assert.deepEqual(await player.poll(), AD);
  await env.settle();
  const gql = env.net.log.filter((r) => r.kind === 'gql');
  assert.ok(gql.length > 0);
  assert.ok(gql.every((r) => !r.session));
  assert.equal(new Set(gql.map((r) => r.type)).size, gql.length, 'chaque type n’est demandé qu’une fois');
  assert.match(env.overlay(), /Pub masquée/);
});

// Tous les types de lecteur reçoivent la pub, sauf par un proxy, qui crée la session
// depuis sa propre IP (constaté 2026-12-15).
const ADS_EXCEPT_PROXY = (channel, type) => (type.startsWith('proxy/') ? false : 'preroll');

test('pub sur tous les types de lecteur : proxy en dernier recours, sans rien qui identifie l’utilisateur', async () => {
  const env = createEnv({ cookie: 'auth-token=jeton-test; unique_id=appareil-test' });
  const player = env.startPlayer();
  await player.loadChannel('chan1', { v2: true });
  env.net.adFor = ADS_EXCEPT_PROXY;
  assert.deepEqual(await player.poll(), LIVE('chan1', 'proxy/eu.luminous.dev'));
  env.clock.runFrames();
  assert.equal(env.toast(), 'Pub bloquée');
  assert.equal(env.overlay(), null);

  // Deux types anonymes avec la pub : la chaîne est tenue pour verrouillée, aucun autre
  // jeton (ni anonyme ni avec la session, qui part de la même IP) avant le proxy.
  const kinds = env.net.log.map((r) => r.kind);
  const proxyAt = kinds.indexOf('proxy');
  assert.ok(proxyAt > kinds.lastIndexOf('gql'));
  assert.deepEqual(env.net.log.filter((r) => r.kind === 'gql').map((r) => r.type), ['highlighter/web', 'popout/web']);
  assert.equal(env.net.count('proxy'), 1);
  assert.equal(env.logs.filter((l) => l.text.includes('pub dans toutes les sessions')).length, 1);

  // Il ne reçoit que la chaîne et des paramètres de format : ni jeton, ni session de lecture,
  // ni identifiant d'appareil, ni cookie, ni référent, ni en-tête.
  const req = env.net.log[proxyAt];
  assert.equal(req.inner, 'chan1.m3u8?platform=web&allow_source=true&allow_audio_only=true&fast_bread=true&supported_codecs=h264');
  assert.equal(req.init.credentials, 'omit');
  assert.equal(req.init.referrerPolicy, 'no-referrer');
  assert.equal(req.init.headers, undefined);
  assert.doesNotMatch(req.url, /jeton-test|appareil-test|play_session_id|sig|token/);

  // Suite de la pub : la playlist média vient directement de Twitch, sans nouvel appel au proxy.
  env.clock.advance(2000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'proxy/eu.luminous.dev'));
  assert.equal(env.net.count('proxy'), 1);
  assert.deepEqual(env.warnings(), []);
});

test('proxy jamais appelé quand un type de lecteur échappe à la pub', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = (channel, type) => (type === 'main' || type === 'highlighter/web' ? 'midroll' : false);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'popout/web'));
  assert.equal(env.net.count('proxy'), 0);
});

test('réponse de proxy menant hors de Twitch : refusée, proxy suivant', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = ADS_EXCEPT_PROXY;
  env.net.proxies['eu.luminous.dev'] = () => '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,IVS-NAME="1080p60"\nhttps://video.exemple.test/live.m3u8\n';
  env.net.proxies['eu2.luminous.dev'] = () => '#EXTM3U\n#EXT-X-MEDIA:TYPE=VIDEO,URI="http://use1.playlist.ttvnw.net/x.m3u8"\n';
  assert.deepEqual(await player.poll(), LIVE('chan1', 'proxy/lb-as.cdn-perfprod.com'));
  assert.ok(env.net.log.every((r) => !String(r.url || '').includes('exemple.test')));
  assert.deepEqual(env.net.log.filter((r) => r.kind === 'proxy').map((r) => r.host), ['eu.luminous.dev', 'eu2.luminous.dev', 'lb-as.cdn-perfprod.com']);
});

test('proxy muet ou en erreur : proxy suivant, puis masque si aucun ne répond', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = ADS_EXCEPT_PROXY;
  env.net.proxies['eu.luminous.dev'] = () => 'muet';
  env.net.proxies['eu2.luminous.dev'] = () => ({ status: 502 });
  const first = player.poll();
  await env.settle();
  env.clock.advance(5000);
  assert.deepEqual(await first, LIVE('chan1', 'proxy/lb-as.cdn-perfprod.com'));

  // Aucun proxy : la pub est masquée, comme avant.
  env.net.adFor = () => false;
  await player.poll();
  env.net.adFor = ADS_EXCEPT_PROXY;
  for (const host of ['eu.luminous.dev', 'eu2.luminous.dev', 'lb-as.cdn-perfprod.com']) env.net.proxies[host] = () => ({ status: 503 });
  assert.deepEqual(await player.poll(), AD);
  env.clock.runFrames();
  assert.match(env.overlay(), /Pub masquée/);
});

test('proxy qui a servi sur une chaîne : essayé en premier à la pub suivante', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = ADS_EXCEPT_PROXY;
  assert.deepEqual(await player.poll(), LIVE('chan1', 'proxy/eu.luminous.dev'));
  env.net.adFor = () => false;
  await player.poll();
  const before = env.net.log.length;
  env.net.adFor = ADS_EXCEPT_PROXY;
  assert.deepEqual(await player.poll(), LIVE('chan1', 'proxy/eu.luminous.dev'));
  assert.equal(env.net.log.slice(before).filter((r) => r.kind === 'gql').length, 0);
});

test('playlistProxies vide : aucun appel à un proxy', async () => {
  const env = createEnv();
  env.window.__ronflux.config.playlistProxies = [];
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = ADS_EXCEPT_PROXY;
  assert.deepEqual(await player.poll(), AD);
  assert.equal(env.net.count('proxy'), 0);
});

// Pause publicitaire : toutes les sessions de la chaîne ont la pub (constaté 2026-12-15), la
// rediffusion en cours d'enregistrement non.
const ADS_EVERYWHERE = () => 'midroll';
const mediaSeq = (text) => +text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)[1];
const segmentCount = (text) => (text.match(/^#EXTINF:/gm) || []).length;

test('mid-roll : rediffusion en cours d’enregistrement préparée au chargement, servie sans autre requête', async () => {
  const env = createEnv();
  const vod = { id: '1234', length: 50 };
  env.net.vodFor = (channel) => (channel === 'chan1' ? vod : null);
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  const live = await player.poll();
  assert.deepEqual(live, LIVE('chan1', 'main'));
  // Dernier numéro chez le lecteur : les segments complets, puis les deux annoncés d'avance.
  const prefetch = (player.lastText.match(/^#EXT-X-TWITCH-PREFETCH:/gm) || []).length;
  assert.equal(prefetch, 2);
  const lastLive = mediaSeq(player.lastText) + segmentCount(player.lastText) - 1 + prefetch;
  assert.equal(env.net.count('vodmaster'), 1, 'rediffusion préparée dès la playlist maîtresse');

  env.net.adFor = ADS_EVERYWHERE;
  const before = env.net.log.length;
  assert.deepEqual(await player.poll(), LIVE('chan1', 'vod'));
  env.clock.runFrames();
  assert.equal(env.toast(), 'Pub bloquée');
  assert.equal(env.overlay(), null);
  // Au début du mid-roll : la playlist du live et celle de la rediffusion, rien d'autre.
  assert.deepEqual(env.net.log.slice(before).map((r) => r.kind), ['media', 'vodmedia']);

  // Les derniers segments, en adresses absolues, numérotés après ceux que le lecteur a lus.
  const first = player.lastText;
  // Lecteur déjà lancé : le segment le plus récent seulement, pour rester près du bout.
  assert.equal(segmentCount(first), 1);
  assert.match(first, /^https:\/\/vod\.cloudfront\.test\/chan1_1234\/1080p60\/49\.ts$/m);
  assert.equal(mediaSeq(first), lastLive + 1);
  // Horodatages différents du live : discontinuité avant le premier segment de la rediffusion.
  assert.match(first, /#EXT-X-DISCONTINUITY-SEQUENCE:0\n[\s\S]*#EXT-X-DISCONTINUITY\n#EXTINF/);

  // La rediffusion avance : un segment de plus, sans nouvelle recherche. Le premier, qui porte
  // la discontinuité, reste : la fenêtre s'allonge.
  const lookups = env.net.count('vodlookup');
  vod.length = 51;
  env.clock.advance(2000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'vod'));
  assert.equal(mediaSeq(player.lastText), mediaSeq(first));
  assert.equal(segmentCount(player.lastText), 2);
  assert.match(player.lastText, /#EXT-X-DISCONTINUITY\n#EXTINF/);
  assert.match(player.lastText, /\/50\.ts$/m);
  assert.equal(env.net.count('vodlookup'), lookups);
  // Au-delà de six segments, elle glisse.
  vod.length = 56;
  env.clock.advance(2000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'vod'));
  assert.equal(mediaSeq(player.lastText), mediaSeq(first) + 1);
  assert.equal(segmentCount(player.lastText), 6);
  assert.match(player.lastText, /#EXT-X-DISCONTINUITY-SEQUENCE:1\n/);

  // Fin de la pub, une minute plus tard : le flux d'origine reprend, numéroté à la suite
  // immédiate de la rediffusion.
  env.net.adFor = () => false;
  env.net.sequenceFor = () => ({ media: 530, live: 530 });
  env.clock.advance(2000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
  assert.equal(mediaSeq(player.lastText), mediaSeq(first) + 7);
  assert.equal((player.lastText.match(/^#EXT-X-DISCONTINUITY$/gm) || []).length, 1);
  assert.match(player.lastText, /#EXT-X-DISCONTINUITY-SEQUENCE:1/);
  assert.deepEqual(env.warnings(), []);
});

test('pre-roll au lancement, toutes les sessions avec pub : rediffusion dès la première playlist', async () => {
  const env = createEnv();
  env.net.vodFor = () => ({ id: '77', length: 8 });
  env.net.adFor = () => 'preroll';
  env.net.sequenceFor = () => ({ media: 0, live: 900 });
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  assert.deepEqual(await player.poll(), LIVE('chan1', 'vod'));
  assert.equal(mediaSeq(player.lastText), 0);
  env.net.adFor = () => false;
  env.clock.advance(2000);
  // Le live suit immédiatement le dernier segment de la rediffusion (0, 1, 2), puis avance.
  assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
  assert.equal(mediaSeq(player.lastText), 3);
  env.net.sequenceFor = () => ({ media: 5, live: 905 });
  env.clock.advance(2000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
  assert.equal(mediaSeq(player.lastText), 8);
});

test('mid-roll : le second lecteur (picture-by-picture) ne touche ni à la numérotation ni à la pub du principal', async () => {
  const env = createEnv();
  env.net.vodFor = () => ({ id: '55', length: 30 });
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  await player.poll();
  env.net.adFor = (channel, type) => (type === 'pbyp' ? false : 'midroll');
  assert.deepEqual(await player.poll(), LIVE('chan1', 'vod'));
  const first = mediaSeq(player.lastText);

  // Le second lecteur s'ouvre, sans pub : rien ne change pour le principal.
  await player.loadSecondary('chan1');
  assert.deepEqual(await player.pollSecondary(), LIVE('chan1', 'pbyp', '480p30'));
  assert.equal(env.dom.reloads.length, 0);
  env.clock.advance(2000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'vod'));
  assert.equal(mediaSeq(player.lastText), first);
  assert.match(player.lastText, /#EXT-X-DISCONTINUITY\n#EXTINF/);
  assert.deepEqual(await player.pollSecondary(), LIVE('chan1', 'pbyp', '480p30'));

  // Pub dans le second lecteur aussi : bloquée, sans message à la page.
  env.net.adFor = () => 'midroll';
  const masks = env.overlay();
  assert.notEqual((await player.pollSecondary()).ad, true);
  env.net.adFor = (channel, type) => (type === 'pbyp' ? false : 'midroll');
  await player.pollSecondary();
  assert.equal(env.overlay(), masks);
  assert.equal(env.dom.reloads.length, 0);

  // Fin de la pub du principal : le live suit la rediffusion, puis le lecteur est rechargé.
  env.net.adFor = () => false;
  env.clock.advance(2000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
  assert.equal(mediaSeq(player.lastText), first + 1);
  await env.settle();
  assert.equal(env.dom.reloads.length, 1);
});

test('mid-rolls successifs avec un second lecteur à chaque fois : le principal reste suivi', async () => {
  const env = createEnv();
  for (const host of ['eu.luminous.dev', 'eu2.luminous.dev', 'lb-as.cdn-perfprod.com']) env.net.proxies[host] = () => ({ status: 503 });
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  await player.poll();
  for (let i = 0; i < 8; i++) {
    env.net.adFor = ADS_EVERYWHERE;
    env.clock.advance(2000);
    assert.deepEqual(await player.poll(), AD);
    assert.match(env.overlay(), /Pub masquée/);
    await player.loadSecondary('chan1');
    await player.pollSecondary();
    env.net.adFor = () => false;
    env.clock.advance(2000);
    assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
    assert.equal(env.overlay(), null, 'masque retiré après le mid-roll ' + (i + 1));
  }
});

test('retour au live après la rediffusion : seuls les derniers segments, à la suite, sans erreur', async () => {
  const env = createEnv();
  env.net.vodFor = () => ({ id: '77', length: 8 });
  env.net.adFor = () => 'preroll';
  env.net.sequenceFor = () => ({ media: 0, live: 900 });
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  assert.deepEqual(await player.poll(), LIVE('chan1', 'vod'));
  // Fenêtre complète d'une trentaine de secondes, numérotée bien au-delà de la rediffusion.
  env.net.adFor = () => false;
  env.net.sequenceFor = () => ({ media: 40, live: 940, segments: 15 });
  env.clock.advance(2000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
  const text = player.lastText;
  assert.equal(mediaSeq(text), 3);
  assert.equal(segmentCount(text), 3);
  assert.match(text, /^#EXT-X-DISCONTINUITY\n#EXTINF:2\.000,live\nhttps:\/\/video-edge\.test\/chan1\/main\/[^/]+\/52\.ts$/m);
  assert.equal((text.match(/^#EXT-X-TWITCH-PREFETCH:/gm) || []).length, 2);
  // Le live avance : segments suivants seulement, numéros continus.
  env.net.sequenceFor = () => ({ media: 41, live: 941, segments: 15 });
  env.clock.advance(2000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
  assert.equal(mediaSeq(player.lastText), 3);
  assert.equal(segmentCount(player.lastText), 4);
  assert.match(player.lastText, /\/55\.ts\n#EXT-X-TWITCH-PREFETCH/);
});

test('rediffusion perdue puis reprise pendant la même pub : numéros nouveaux et discontinuité', async () => {
  const env = createEnv();
  let vod = { id: '9', length: 40 };
  env.net.vodFor = () => vod;
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  await player.poll();
  env.net.adFor = ADS_EVERYWHERE;
  for (const host of ['eu.luminous.dev', 'eu2.luminous.dev', 'lb-as.cdn-perfprod.com']) env.net.proxies[host] = () => ({ status: 503 });
  assert.deepEqual(await player.poll(), LIVE('chan1', 'vod'));

  // Une lecture de la rediffusion échoue : masque, segments de pub pendant 10 s.
  vod = null;
  let served = 0;
  for (let i = 0; i < 5; i++) {
    env.clock.advance(2000);
    assert.deepEqual(await player.poll(), AD);
    served = Math.max(served, mediaSeq(player.lastText) + segmentCount(player.lastText) - 1);
  }
  vod = { id: '9', length: 41 };
  env.clock.advance(2000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'vod'));
  assert.ok(mediaSeq(player.lastText) > served, 'numéros déjà reçus par le lecteur');
  assert.match(player.lastText, /#EXT-X-DISCONTINUITY\n#EXTINF/);
});

test('mid-roll après 25 min de live : rediffusion rafraîchie hors pub, aucune recherche au début de la pub', async () => {
  const env = createEnv();
  const vod = { id: '42', length: 10 };
  env.net.vodFor = () => vod;
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  for (let i = 0; i < 25; i++) {
    env.clock.advance(60000);
    vod.length++;
    assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
  }
  assert.ok(env.net.count('vodmaster') >= 2, 'liste rafraîchie pendant le live');
  env.net.adFor = ADS_EVERYWHERE;
  const before = env.net.log.length;
  env.clock.advance(2000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'vod'));
  assert.deepEqual(env.net.log.slice(before).map((r) => r.kind), ['media', 'vodmedia']);
});

test('recherche de la rediffusion en échec au chargement : réessayée dès la pub', async () => {
  const env = createEnv();
  let fail = true;
  env.net.vodFor = () => { if (fail) throw new Error('réseau'); return { id: '7', length: 10 }; };
  for (const host of ['eu.luminous.dev', 'eu2.luminous.dev', 'lb-as.cdn-perfprod.com']) env.net.proxies[host] = () => ({ status: 503 });
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  fail = false;
  env.clock.advance(30000);
  env.net.adFor = ADS_EVERYWHERE;
  assert.deepEqual(await player.poll(), LIVE('chan1', 'vod'));
});

test('« pas de rediffusion » puis échec réseau : réessayée dès la pub', async () => {
  const env = createEnv();
  let mode = 'none';
  env.net.vodFor = () => { if (mode === 'error') throw new Error('réseau'); return mode === 'none' ? null : { id: '8', length: 10 }; };
  for (const host of ['eu.luminous.dev', 'eu2.luminous.dev', 'lb-as.cdn-perfprod.com']) env.net.proxies[host] = () => ({ status: 503 });
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  mode = 'error';
  env.clock.advance(3 * 60000 + 1000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
  mode = 'ok';
  env.clock.advance(30000);
  env.net.adFor = ADS_EVERYWHERE;
  assert.deepEqual(await player.poll(), LIVE('chan1', 'vod'));
});

test('pre-roll : les types de lecteur avant la rediffusion', async () => {
  const env = createEnv();
  env.net.vodFor = () => ({ id: '5', length: 10 });
  env.net.adFor = (channel, type) => (type === 'main' ? 'preroll' : false);
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  assert.deepEqual(await player.poll(), LIVE('chan1', 'highlighter/web'));
});

test('sans rediffusion : proxys, puis masque', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = ADS_EVERYWHERE;
  for (const host of ['eu.luminous.dev', 'eu2.luminous.dev', 'lb-as.cdn-perfprod.com']) env.net.proxies[host] = () => ({ status: 503 });
  assert.deepEqual(await player.poll(), AD);
  assert.equal(env.net.count('vodlookup'), 1);
  assert.equal(env.net.count('proxy'), 3);
  env.clock.runFrames();
  assert.match(env.overlay(), /Pub masquée/);
});

test('vodFallback à false : aucune recherche de rediffusion', async () => {
  const env = createEnv();
  env.window.__ronflux.config.vodFallback = false;
  env.window.__ronflux.config.playlistProxies = [];
  env.net.vodFor = () => ({ id: '1', length: 5 });
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = ADS_EVERYWHERE;
  assert.deepEqual(await player.poll(), AD);
  assert.equal(env.net.count('vodlookup'), 0);
});

const mediaSequence = (text) => +text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)[1];

test('pre-roll bloqué : retour au flux d’origine sans rechargement, dans la numérotation du secours', async () => {
  // Le rechargement demande un nouveau jeton, et Twitch sert alors un nouveau pre-roll : le
  // lecteur restait sans fin sur le flux de secours (360p). Sans rechargement, la session du
  // pre-roll, numérotée à partir de 0, figeait l'image : le lecteur attendait des segments
  // plus récents que ceux du secours.
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = (channel, type) => (type === 'main' ? 'preroll' : false);
  env.net.sequenceFor = (channel, type) => (type === 'main' ? { media: 0, live: 4601 } : { media: 4587, live: 4587 });
  assert.deepEqual(await player.poll(), LIVE('chan1', 'highlighter/web'));
  assert.equal(mediaSequence(player.lastText), 4587);

  env.clock.advance(60000);
  env.net.adFor = () => false;
  env.net.sequenceFor = (channel, type) => (type === 'main' ? { media: 9, live: 4602 } : { media: 4602, live: 4602 });
  assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
  assert.equal(mediaSequence(player.lastText), 4602);
  assert.equal(env.dom.reloads.length, 0);
});

test('flux d’origine jamais remplacé : numérotation laissée telle quelle', async () => {
  // Pub masquée faute de secours : le lecteur a suivi la numérotation de sa session.
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = () => 'preroll';
  env.net.sequenceFor = () => ({ media: 0, live: 4601 });
  assert.deepEqual(await player.poll(), AD);
  env.net.adFor = () => false;
  env.net.sequenceFor = () => ({ media: 9, live: 4602 });
  assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
  assert.equal(mediaSequence(player.lastText), 9);

  // Nouvelle playlist maîtresse (lecteur rechargé) : le lecteur repart de la numérotation reçue.
  env.net.adFor = (channel, type) => (type === 'main' ? 'preroll' : false);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'highlighter/web'));
  await player.loadChannel('chan1');
  env.net.adFor = () => false;
  assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
  assert.equal(mediaSequence(player.lastText), 9);
});

test('pre-roll servi après un rechargement : plus de rechargement après les mid-rolls', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  const roll = async (kind) => {
    env.net.adFor = (channel, type) => (type === 'main' ? kind : false);
    assert.deepEqual(await player.poll(), LIVE('chan1', 'highlighter/web'));
    env.clock.advance(5000);
    env.net.adFor = () => false;
    assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
  };

  await roll('midroll');
  assert.equal(env.dom.reloads.length, 1);
  await roll('preroll');
  assert.equal(env.dom.reloads.length, 1);
  env.clock.advance(120000);
  await roll('midroll');
  assert.equal(env.dom.reloads.length, 1);
});

test('mid-roll sans pre-roll après le rechargement : le lecteur est rechargé à chaque fois', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  for (let i = 1; i <= 2; i++) {
    env.net.adFor = (channel, type) => (type === 'main' ? 'midroll' : false);
    assert.deepEqual(await player.poll(), LIVE('chan1', 'highlighter/web'));
    env.clock.advance(60000);
    env.net.adFor = () => false;
    assert.deepEqual(await player.poll(), LIVE('chan1', 'main'));
    assert.equal(env.dom.reloads.length, i);
  }
});

test('bug 1 : le message « Pub bloquée » disparaît même si requestAnimationFrame est suspendu', async () => {
  // Onglet en arrière-plan ou fenêtre recouverte (jeu en plein écran) : le navigateur ne dessine
  // plus d'image, mais les minuteurs tournent toujours.
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = (channel, type) => (type === 'main' ? 'midroll' : false);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'highlighter/web'));

  env.clock.advance(5000);
  // Retour sur l'onglet : les images en attente sont dessinées.
  env.clock.runFrames();
  assert.equal(env.toast(), null, 'le message est resté affiché');
});

test('bug 2 : tous les secours ont la pub, masque, puis nouvel essai et retour du live dès qu’un secours redevient propre', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  let cleanType = null;
  env.net.adFor = (channel, type) => (type === cleanType ? false : 'midroll');

  assert.deepEqual(await player.poll(), AD);
  const overlay = env.overlay();
  assert.ok(overlay, 'le lecteur doit être masqué');
  assertUiText(overlay);
  assert.equal(env.dom.video.muted, true);
  // Verrou : deux types anonymes avec la pub suffisent, les autres ne sont pas demandés.
  const types = 2;
  assert.equal(env.net.count('gql'), types);

  // Pendant le délai avant un nouvel essai (10 s) : aucune recherche, le masque reste.
  for (let i = 0; i < 4; i++) {
    env.clock.advance(2000);
    assert.deepEqual(await player.poll(), AD);
  }
  assert.equal(env.net.count('gql'), types);
  assert.ok(env.overlay());
  assert.equal(env.dom.video.muted, true);

  // Le verrou se lève : au bout des 10 s, nouvelle recherche et retour du live.
  cleanType = 'highlighter/web';
  env.clock.advance(2000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'highlighter/web'));
  assert.equal(env.overlay(), null);
  assert.equal(env.dom.video.muted, false);
  assert.equal(env.toast(), 'Pub bloquée');
  assert.equal(env.warnings('worker').filter((w) => w.includes('aucun flux de secours')).length, 1);
});

test('bug 3 : changement de chaîne (raid) pendant une pub masquée, masque retiré et son rendu', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = (channel) => (channel === 'chan1' ? 'midroll' : false);
  assert.deepEqual(await player.poll(), AD);
  assert.ok(env.overlay());
  assert.equal(env.dom.video.muted, true);

  await player.loadChannel('chan2');
  assert.equal(env.overlay(), null);
  assert.equal(env.dom.video.muted, false);
  assert.deepEqual(await player.poll(), LIVE('chan2', 'main'));
  assert.equal(env.dom.reloads.length, 0, 'le lecteur qui démarre sur la nouvelle chaîne ne doit pas être rechargé');
});

test('changement de chaîne pendant une pub bloquée : pas de rechargement du lecteur', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = (channel, type) => (channel === 'chan1' && type === 'main' ? 'midroll' : false);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'highlighter/web'));

  await player.loadChannel('chan2');
  assert.deepEqual(await player.poll(), LIVE('chan2', 'main'));
  assert.equal(env.dom.reloads.length, 0);
});

test('worker terminé pendant une pub masquée : masque retiré et son rendu', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = () => 'midroll';
  assert.deepEqual(await player.poll(), AD);
  assert.ok(env.overlay());

  player.terminate();
  assert.equal(env.overlay(), null);
  assert.equal(env.dom.video.muted, false);
});

test('le secours prend la pub à son tour : passage au type suivant, sans second message', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  const withAd = new Set(['main']);
  env.net.adFor = (channel, type) => (withAd.has(type) ? 'midroll' : false);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'highlighter/web'));

  withAd.add('highlighter/web');
  env.clock.advance(2000);
  assert.deepEqual(await player.poll(), LIVE('chan1', 'popout/web'));
  assert.equal(env.toastCount(), 1);
  assert.equal(env.overlay(), null);
});

test('injection trop tardive : message court qui ne parle pas de l’extension Firefox seule', async () => {
  const env = createEnv();
  env.clock.advance(5000);
  const text = env.toast();
  assert.match(text || '', /trop tard/);
  assertUiText(text);
  const warning = env.warnings('page').join('\n');
  assert.match(warning, /trop tard/);
  assert.doesNotMatch(text + '\n' + warning, /extension Firefox/);
});

test('pas de message d’injection tardive quand le worker a été enveloppé puis terminé', async () => {
  const env = createEnv();
  env.startPlayer().terminate();
  env.clock.advance(5000);
  assert.equal(env.toast(), null);
  assert.deepEqual(env.warnings(), []);
});
