---
name: verifier-twitch
description: Vérifier si Twitch a changé quelque chose qui touche Ronflux (pubs, types de lecteur, playlists, jetons), si l'extension bloque toujours les pubs sur de vrais lives, et la corriger si besoin. À utiliser dès que l'utilisateur demande si le bloqueur marche encore, si Twitch a changé quelque chose, ou signale que des pubs reviennent.
---

# Vérifier Ronflux contre le Twitch du jour

Deux sondes, puis un verdict. La sonde réseau dit ce que Twitch sert ; seule la sonde extension
dit ce que vit l'utilisateur : ne jamais conclure sur la première seule. Le jour du premier
essai, Node recevait des flux `highlighter` sans pub au moment même où le navigateur, avec
l'extension, recevait le pre-roll sur tous les types.

## 1. Préparer

```bash
node tests/ronflux.test.js                      # le jeu d'essai doit passer avant tout
powershell -ExecutionPolicy Bypass -File .\build.ps1   # dist/ à jour, sinon on teste l'ancien code
npx playwright install --no-shell chromium     # une fois par machine
```

Jamais `install.ps1` (il ferme le navigateur de l'utilisateur), jamais `release.ps1` sans le
demander.

## 2. Sonde réseau

```bash
node .claude/skills/verifier-twitch/sonde-reseau.mjs --passages=2 --proxys
```

Elle lit `AD_RE`, `forceMainPlayerType`, `backupPlayerTypes` et `playlistProxies` dans
`src/ronflux.user.js`, interroge les ~30 lives les plus regardés en visiteur anonyme, et ne
montre que les chaînes où une colonne a une pub ou une erreur. Lire :

- **Colonnes `ERREUR`** (jeton refusé, usher en erreur, maîtresse sans `#EXT-X-STREAM-INF`, URL
  média inconnue) : Twitch a changé un format dont Ronflux dépend. C'est la cassure la plus grave.
- **`site/web` en `pub:PREROLL`** sur environ la moitié des chaînes : normal, c'est le témoin. À
  zéro, Twitch ne sert pas de pub en ce moment : refaire plus tard, rien ne peut être conclu.
- **Le type principal** (`highlighter/web` aujourd'hui) **et les types de secours** : ceux qui
  restent `ok` là où `site/web` a la pub sont ceux qui servent encore.
- **Les proxys** : ok là où tous les types ont la pub ?
- La dernière ligne donne les chaînes à pre-roll, à passer à l'étape 3.

Les résultats changent d'une minute à l'autre et d'une chaîne à l'autre : au moins deux
passages, et comparer les colonnes d'un même passage, jamais deux passages entre eux. Le
2026-12-15, `highlighter` et les proxys passaient sans pub vers 18 h 40 et recevaient tous le
pre-roll cinq minutes plus tard, avec `curl` comme avec `fetch`. Quand tout passe en `pub`, proxys
compris, attendre et refaire : c'est peut-être l'adresse IP, après des centaines de requêtes, qui
est marquée (hypothèse non vérifiée).

## 3. Sonde extension

```bash
node .claude/skills/verifier-twitch/sonde-extension.mjs <chaînes à pre-roll de l'étape 2> --secondes=40
```

Trois à cinq chaînes suffisent. Verdict par chaîne :

| Verdict | Sens |
|---|---|
| `pub bloquée : <type> (<qualité>)` | marche |
| `pas de pub` | rien à bloquer à ce passage (ou le type principal a évité la pub) |
| `pub masquée (aucun flux sans pub)` | dégradé : écran noir et son coupé le temps de la pub |
| `PUB VUE sans détection` | marqueurs de pub changés : `AD_RE` ne les reconnaît plus |
| `CASSÉ : …` | script, worker ou format Twitch : le lecteur peut être touché |

Pour savoir pourquoi un secours échoue, relancer sur une chaîne avec `--debug` : chaque type
essayé apparaît avec « contient aussi une pub » ou « échec, <raison> ».

## 4. Diagnostiquer

| Symptôme | Où regarder dans `src/ronflux.user.js` |
|---|---|
| Masquée partout, un type `ok` en sonde réseau | ordre de `backupPlayerTypes`, `forceMainPlayerType` |
| Masquée partout, aucun type `ok` | Twitch impose la pub à l'IP sur la chaîne (~17 min, tous types et Client-ID) : rien à faire côté types. Vérifier le relais (`curl https://ronflux-relais.feitanx.com/playlist/<chaîne>.m3u8`, puis la playlist média de la réponse) et `playlistProxies` |
| `PUB VUE sans détection` | `AD_RE`, `MIDROLL_RE` : lire une playlist média à la main |
| Worker non enveloppé, hook absent | enveloppe de `window.Worker`, `fetchSync` |
| « playlist maîtresse non reconnue » | `isMasterPlaylistUrl`, `onMaster` (forme de l'URL usher) |
| URL média inconnue | `isMediaPlaylistUrl` |
| Jeton refusé | `getAccessToken` (requête `PlaybackAccessToken_Template`, Client-ID) |
| Masque qui dure après la pub | `handleMedia` : la fin de pub attend une playlist sans aucun marqueur, et ils y restent ~35 s après un pre-roll |
| Pas de rechargement, ou image figée | `maybeReloadAfterAd`, `toLiveSequence` |

Avant de corriger, refaire la mesure en cause pour vérifier qu'elle se reproduit : beaucoup
d'écarts disparaissent au passage suivant.

## 5. Corriger

- Modifier seulement `src/ronflux.user.js` (jamais `dist/`), en tenant compte des zones à relire
  de près de `REVIEW.md` (`workerMain` autonome, aucune exception à son premier niveau).
- Mettre à jour les commentaires « État constaté le <date> » de `CONFIG` avec ce qui a été mesuré.
- Ajouter le scénario au jeu d'essai (`tests/ronflux.test.js`, faux réseau de
  `tests/harness.js` : `env.net.adFor`, `env.net.proxies`) et vérifier qu'il échoue sans la
  correction.
- `node tests/ronflux.test.js`, `build.ps1`, puis l'étape 3 à nouveau sur les mêmes chaînes : la
  correction n'est validée que là.
- Relecture du diff par l'agent `relecteur` avant le push (consigne globale), puis commit et push
  sur `main`. La publication (`release.ps1`, stores, site) se demande à l'utilisateur.

## 6. Rendre compte

Dire en clair : marche / dégradé / cassé, ce que Twitch a changé (avec la mesure qui le montre),
ce qui a été corrigé, et ce qui n'a pas pu être vérifié (par exemple aucun mid-roll trouvé en
cours : ils sont rares, `sonde-reseau.mjs` les montre en `pub:MIDROLL`).

Requêtes : User-Agent `agent-local`, visiteur anonyme, aucune donnée de l'utilisateur.
