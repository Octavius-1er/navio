# Navio

Navio est un navigateur dans le navigateur : des onglets, une barre d'adresse, des favoris et un coffre à mots de passe, dans une simple page web. Rien à installer, pas de compte.

> **N'utilisez pas Navio pour votre banque ni pour votre messagerie principale.** Les sites ouverts dans Navio partagent le même espace : ils ne sont pas aussi bien séparés que dans un navigateur classique.

## Lancer en local

Il faut Node.js 22 ou plus récent.

```bash
npm ci --ignore-scripts
npm start
```

Ouvrez ensuite <http://localhost:3000> dans un Chrome récent. Firefox et Edge n'ont pas été testés. Safari 26 et les versions plus anciennes ne sont pas compatibles.

## Tests

```bash
npm test
```

Les tests d'interface utilisent Google Chrome et sont ignorés s'il est absent.

## Comment ça marche

- **Application** (`http://localhost:3000`) : la barre, les onglets, l'historique et le coffre.
- **Contenu** (`http://127.0.0.1:3001`) : les sites visités, chargés par [Scramjet](https://github.com/MercuryWorkshop/scramjet), et le relais.

Ce sont deux origines différentes, pour qu'un site visité ne puisse pas lire le coffre. **Ne les réunissez jamais sur la même adresse.** Les détails sont dans [ARCHITECTURE.md](ARCHITECTURE.md).

Le coffre est chiffré avec un mot de passe maître et reste dans le navigateur du visiteur. Un mot de passe maître oublié ne peut pas être récupéré.

Le relais voit les noms des sites visités, les heures et les volumes, ainsi que le contenu des pages `http://` non chiffrées. Il ne voit pas le contenu des pages `https://`.

## Mode sécurisé

Il est activé par défaut et se coupe dans « Réglages ». Le relais se connecte alors aux adresses que DuckDuckGo, Google, Bing, Brave Search et YouTube réservent au filtrage des contenus pour adultes (`server/safe-search.js`). Qwant et les autres sites ne sont pas filtrés. Ce n'est pas un contrôle parental.

## Code d'accès

Laissez `ACCESS_CODE` vide pour un Navio ouvert à tous. Avec un code d'au moins 8 caractères (réglé sur le service « content »), le relais ne sert que les personnes qui le connaissent. Le changer redémarre le service et coupe les accès en cours. Il n'y a ni compte ni inscription, et ce n'est pas un mot de passe par personne.

## Mettre en ligne

1. **Vérifiez que l'hébergeur accepte un proxy web public**, par écrit. Beaucoup l'interdisent, et les règles de Render sont ambiguës.
2. Remplissez les mentions `[À COMPLÉTER : …]` dans `public/app/pages/` et faites relire ces textes.
3. Réglez au moins `SOURCE_URL` (l'adresse publique de ce dépôt) et `ABUSE_CONTACT`. Tous les réglages sont décrits dans `.env.example`.
4. Sur Render, `render.yaml` crée les deux services. Ailleurs, utilisez le `Dockerfile` (jamais construit ni testé à ce jour).
5. Après la mise en ligne, ouvrez Navio et lisez le journal du serveur de contenu pour régler `TRUST_PROXY_HOPS`. Une valeur trop haute permet de contourner les limites par adresse IP.

Le trafic vidéo est lourd : surveillez le volume inclus dans votre offre.

## Limites connues

- Certains sites bloquent les serveurs ou demandent une vérification anti-robot.
- La connexion à de vrais comptes n'a pas été testée.
- Scramjet embarque une version de `domutils` qui a des failles connues, sans correctif à ce jour : une page piégée peut figer son onglet.

## Licence

[AGPL-3.0-only](LICENSE). Si vous mettez en ligne une version modifiée, vous devez en proposer le code source à ses utilisateurs.

Navio n'est affilié à aucun des sites que l'on peut y visiter.
