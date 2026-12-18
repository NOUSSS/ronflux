# Ronflux

Bloqueur des pubs des lives Twitch : extensions Firefox et Chrome et userscript, tirés de
`src/ronflux.user.js` et `extension/` par `build.ps1`, plus le site (`site/`). Construction,
publication et diagnostic : `README.md`. Avant de modifier `src/` ou un script `.ps1`, lire
`REVIEW.md` : les pièges du code et les zones à relire de près y sont.

## Jamais

- Lancer `install.ps1` : il ferme le navigateur de l'utilisateur pour réinstaller l'extension.
- Lancer `release.ps1` sans `-DryRun` dans le dépôt : il monte la version, signe avec les vraies
  clés AMO, commite et déploie le site. La publication (stores, site) se demande. Pour le tester :
  `REVIEW.md`, « Exécuter le code ».
- Modifier `dist/` : c'est la sortie du build, ignorée par git.

## Commandes

- Jeu d'essai : `node tests/ronflux.test.js` (sans dépendance ; banc d'essai décrit en tête de
  `tests/harness.js`).
- Build : `powershell -ExecutionPolicy Bypass -File .\build.ps1` (Windows PowerShell 5.1). Une
  session sans PowerShell le dit au lieu de compter le build comme vérifié.
- Paquets, après le build : `npm run lint:firefox`, puis `npm run check:chrome` (vrai live Twitch).
- Site : `npm --prefix site ci` une fois, `npm --prefix site run build`, puis
  `npm --prefix site run preview -- --port 5181` et `node tools/captures.mjs` (captures ordinateur
  et téléphone dans `dist/captures/` ; `CHROMIUM=/opt/pw-browsers/chromium` en session cloud).
- Comportement réel face à Twitch : skill `verifier-twitch`.

## Travail

- Vérifier avant de dire fini : le jeu d'essai toujours ; le build et les paquets si `src/`,
  `extension/`, `tools/` ou un `.ps1` change ; le build du site et les captures si `site/`
  change. Montrer la preuve (sortie de commande, capture, essai) dans la PR ou la réponse.
- Prouver un correctif n'oblige pas à garder un test. Un test ne reste que s'il attrape une
  régression plausible que le jeu d'essai existant ne verrait pas ; « Tests gardés : aucun » est
  une réponse normale. Étendre `tests/ronflux.test.js` plutôt que créer un fichier. Pas de test
  qui recopie une constante.
- Avant de dire fini, repasser les surfaces que le changement peut toucher et dire lesquelles
  s'appliquaient : Firefox, Chrome et userscript ; visiteur anonyme et compte connecté (jetons et
  usher v1 ou v2 différents) ; pre-roll et mid-roll ; fin de pub par fin normale, changement de
  chaîne ou raid, worker terminé, onglet en arrière-plan ; plusieurs lecteurs dans la page ;
  popup ; site sur ordinateur et téléphone ; chemins publics partagés entre `tools/common.ps1`,
  `release.ps1` et le site.
- Relecture : avant la PR, faire relire le diff complet par un sous-agent neuf (l'agent
  `relecteur` s'il est installé), en lui donnant seulement la branche de base, l'objectif en une
  phrase et la profondeur, jamais son propre raisonnement. « Aucun bug » est une réponse
  normale ; vérifier chaque bug rapporté avant de le corriger.
- Une même correction demandée deux fois devient une vérification (test, script) plutôt qu'une
  ligne de consigne ; une ligne de consigne seulement si rien ne peut la vérifier. Une règle que
  l'ancien code viole garde une liste d'exceptions, elle n'est jamais coupée.
- Consignes : n'écrire que ce que le code ne dit pas (pièges, décisions, commandes, interdits) ;
  réécrire un passage plutôt que d'empiler. Détail : `.claude/rules/consignes.md`.
