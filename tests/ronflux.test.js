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

// Tous les types de lecteur reçoivent la pub, sauf par un relais ou proxy, qui crée la session
// depuis sa propre IP (constaté 2026-12-15).
const ADS_EXCEPT_PROXY = (channel, type) => (type.startsWith('proxy/') ? false : 'preroll');

test('pub sur tous les types de lecteur : proxy en dernier recours, sans rien qui identifie l’utilisateur', async () => {
  const env = createEnv({ cookie: 'auth-token=jeton-test; unique_id=appareil-test' });
  const player = env.startPlayer();
  await player.loadChannel('chan1', { v2: true });
  env.net.adFor = ADS_EXCEPT_PROXY;
  assert.deepEqual(await player.poll(), LIVE('chan1', 'proxy/ronflux-relais.feitanx.com'));
  env.clock.runFrames();
  assert.equal(env.toast(), 'Pub bloquée');
  assert.equal(env.overlay(), null);

  // Deux types anonymes avec la pub : la chaîne est verrouillée pour cette IP, aucun autre
  // jeton (ni anonyme ni avec la session, qui part de la même IP) avant le proxy.
  const kinds = env.net.log.map((r) => r.kind);
  const proxyAt = kinds.indexOf('proxy');
  assert.ok(proxyAt > kinds.lastIndexOf('gql'));
  assert.deepEqual(env.net.log.filter((r) => r.kind === 'gql').map((r) => r.type), ['highlighter/web', 'popout/web']);
  assert.equal(env.net.count('proxy'), 1);
  assert.equal(env.logs.filter((l) => l.text.includes('pub imposée')).length, 1);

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
  assert.deepEqual(await player.poll(), LIVE('chan1', 'proxy/ronflux-relais.feitanx.com'));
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
  env.net.proxies['ronflux-relais.feitanx.com'] = () => ({ status: 502 });
  env.net.proxies['eu.luminous.dev'] = () => '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,IVS-NAME="1080p60"\nhttps://video.exemple.test/live.m3u8\n';
  env.net.proxies['eu2.luminous.dev'] = () => '#EXTM3U\n#EXT-X-MEDIA:TYPE=VIDEO,URI="http://use1.playlist.ttvnw.net/x.m3u8"\n';
  assert.deepEqual(await player.poll(), LIVE('chan1', 'proxy/lb-as.cdn-perfprod.com'));
  assert.ok(env.net.log.every((r) => !String(r.url || '').includes('exemple.test')));
  assert.deepEqual(env.net.log.filter((r) => r.kind === 'proxy').map((r) => r.host), ['ronflux-relais.feitanx.com', 'eu.luminous.dev', 'eu2.luminous.dev', 'lb-as.cdn-perfprod.com']);
});

test('proxy muet ou en erreur : proxy suivant, puis masque si aucun ne répond', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = ADS_EXCEPT_PROXY;
  env.net.proxies['ronflux-relais.feitanx.com'] = () => ({ status: 503 });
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
  for (const host of ['ronflux-relais.feitanx.com', 'eu.luminous.dev', 'eu2.luminous.dev', 'lb-as.cdn-perfprod.com']) env.net.proxies[host] = () => ({ status: 503 });
  assert.deepEqual(await player.poll(), AD);
  env.clock.runFrames();
  assert.match(env.overlay(), /Pub masquée/);
});

test('proxy qui a servi sur une chaîne : essayé en premier à la pub suivante', async () => {
  const env = createEnv();
  const player = env.startPlayer();
  await player.loadChannel('chan1');
  env.net.adFor = ADS_EXCEPT_PROXY;
  assert.deepEqual(await player.poll(), LIVE('chan1', 'proxy/ronflux-relais.feitanx.com'));
  env.net.adFor = () => false;
  await player.poll();
  const before = env.net.log.length;
  env.net.adFor = ADS_EXCEPT_PROXY;
  assert.deepEqual(await player.poll(), LIVE('chan1', 'proxy/ronflux-relais.feitanx.com'));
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
