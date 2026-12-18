---
paths:
  - "**/AGENTS.md"
  - "**/CLAUDE.md"
  - "REVIEW.md"
  - ".claude/**/*.md"
---

# Écrire une consigne

Tout ce qui est chargé à chaque session coûte un peu d'attention sur chaque tâche. N'écrire que
ce que l'agent ne trouverait pas en lisant le code, ou qu'il mettrait du temps à retrouver :

- un piège (comportement de Twitch ou d'un store, code qui semble mort mais ne l'est pas) ;
- une décision qui n'est pas dans le dépôt (choix du propriétaire, ce qui a été essayé et
  écarté, avec la raison en une demi-phrase) ;
- les commandes, et comment vérifier son travail ;
- ce qu'il ne faut jamais faire, et pourquoi.

Ne pas écrire :

- ce que fait le code, ni la liste de ses fichiers, champs, constantes ou délais : un chemin
  suffit ;
- le récit d'un incident ou d'une PR : garder la règle qu'il a laissée ; le détail daté va dans
  le commentaire du code qu'il justifie (« État constaté le … » de `CONFIG`), l'historique dans
  git ;
- un « depuis le … » ajouté à la suite d'un passage : réécrire le passage ;
- la même règle dans deux fichiers : un seul l'écrit, l'autre y renvoie ;
- une règle qu'un test ou un script vérifie déjà : au plus son nom en renvoi ;
- de l'insistance (majuscules, gras, IMPORTANT).

Où la mettre : d'abord dans un test ou un script si elle peut se vérifier ; `AGENTS.md` pour ce
qui vaut dans toute session ; `REVIEW.md` pour les pièges à relire ; un skill pour une procédure
en plusieurs étapes.
