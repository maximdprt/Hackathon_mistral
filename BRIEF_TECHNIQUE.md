# Hackathon Mistral — France 3D et transports en temps réel

## Mission

Construire une carte web 3D des transports français. Paris est la première ville. Le test d'architecture est d'ajouter une deuxième ville avec le même rendu, la même fiche véhicule et une nouvelle source de données. À terme, la vue nationale relie ces villes avec les trains interurbains et peut accueillir l'aérien, le maritime, le trafic routier et la mobilité partagée.

Scène de démo proposée : vue France → zoom vers Paris → suivi d'un véhicule de surface → sélection d'un arrêt → question à Mistral sur les perturbations → surlignage des lignes concernées → transition vers la seconde ville. Préparer un replay daté pour montrer le parcours même si le direct est calme.

## Point de départ pour les coéquipiers et leurs IA

- [Dépôt de l'équipe](https://github.com/maximdprt/Hackathon_mistral). Lors de l'analyse, le dépôt définissait le projet et les conventions dans son README, et la stack restait à choisir. Relire le README et l'état du code avant d'implémenter.
- Respecter le flux de contribution du README : branche de fonctionnalité, pull request et revue. Garder les clés dans un fichier local ignoré ou dans le gestionnaire de secrets du déploiement.
- Stack proposée à valider selon le code existant : TypeScript, MapLibre GL JS, OpenFreeMap, une collecte serveur et un état de mobilité commun aux villes. Les interfaces et routes décrites ci-dessous sont des propositions.
- MVP : une ligne parisienne en surface, quelques véhicules et deux villes sélectionnables. Pour la seconde, choisir un flux testé, idéalement avec des coordonnées de véhicules et une licence compatible.
- Analyse des projets de référence effectuée sur **Paris Viz `bff8c8e`** et **TinyTrains `5598ced`**. Les flux PRIM n'ont pas été appelés avec une clé. Restent à vérifier la couverture, les quotas, les conditions d'accès, les droits de redistribution et le format réellement servi pour la ligne retenue.

## Sources à brancher

| Priorité | Source | Utilisation | Ce que l'on reçoit |
| --- | --- | --- | --- |
| MVP | [GTFS officiel d'Île-de-France Mobilités](https://prim.iledefrance-mobilites.fr/fr/jeux-de-donnees/offre-horaires-tc-gtfs-idfm) | Référentiel parisien, rafraîchi périodiquement | ZIP contenant lignes, courses, arrêts, horaires, calendriers et tracés selon les fichiers disponibles |
| MVP | [PRIM EstimatedTimetable](https://prim.iledefrance-mobilites.fr/aide-et-contact/documentation/prise-en-main-des-api/prise-en-main-des-api-prochains-passages/structure-des-requetes-parametres-dappel) | Prévisions en lot, fusionnées avec les courses GTFS | Réponse SIRI Lite. Horaires de passage, références de lignes et d'arrêts, annulations selon le flux |
| MVP | [OpenFreeMap et exemple MapLibre](https://maplibre.org/maplibre-gl-js/docs/examples/display-buildings-in-3d/) | Fond de carte et bâtiments en volume | Tuiles vectorielles, emprises et hauteurs de rendu |
| MVP | [Catalogue transport.data.gouv.fr](https://doc.transport.data.gouv.fr/outils/outils-disponibles-sur-le-pan/api) et [carte des flux](https://transport.data.gouv.fr/explore?gtfs-rt=yes) | Choisir le deuxième réseau | `GET https://transport.data.gouv.fr/api/datasets` catalogue les ressources. Consommer ensuite les URL des flux producteurs |
| Démo | [PRIM Info Trafic](https://prim.iledefrance-mobilites.fr/fr/aide-et-contact/documentation/prise-en-main-des-api/api-information-trafic-travaux/api-messages-affiches-sur-les-ecrans) | Alertes cartographiques et contexte pour Mistral | Messages de perturbations et travaux, avec périmètre selon le flux |
| Démo | [PRIM StopMonitoring](https://prim.iledefrance-mobilites.fr/apis/idfm-ivtr-requete_unitaire) | Prochains départs pour un arrêt | Prévisions par arrêt. Les données déjà ingérées via EstimatedTimetable peuvent suffire pour une première fiche |
| Extension | [SNCF GTFS et GTFS-RT](https://transport.data.gouv.fr/datasets/horaires-sncf) | TER, Intercités, TGV | Horaires et mises à jour. Pour estimer une position entre gares, ajouter un tracé exploitable |
| Extension | [Vélib’ GBFS](https://transport.data.gouv.fr/resources/50823?locale=fr) et [catalogue national](https://transport.data.gouv.fr/explore) | Vélos et mobilité partagée | Emplacements et disponibilité, notamment `station_information` et `station_status` |
| Extension | [OpenSky](https://github.com/openskynetwork/opensky-api/blob/master/docs/free/rest.rst) | Aérien | Positions, altitude, cap et vitesse selon la couverture. Vérifier les conditions d'affichage public et les quotas |
| Extension | [Bison Futé, DATEX II](https://transport.data.gouv.fr/datasets/etat-de-circulation-en-temps-reel-sur-le-reseau-national-routier-non-concede/) | Trafic routier agrégé | Débits, vitesses moyennes et état des axes du périmètre publié |
| Extension | [AISHub](https://www.aishub.net/api) | Maritime | Positions AIS. L'accès documenté est lié à une contribution de données |
| Extension | [Géoplateforme IGN](https://cartes.gouv.fr/aide/fr/guides-utilisateur/utiliser-les-services-de-la-geoplateforme/diffusion/) et [géocodage IGN](https://cartes.gouv.fr/aide/fr/guides-utilisateur/utiliser-les-services-de-la-geoplateforme/geocodage/) | Bâti, relief, orthophotos et recherche d'adresse | Services cartographiques et coordonnées de recherche |

Pour ajouter une ville, contrôler un échantillon de son GTFS-RT : **`VehiclePosition`** fournit des coordonnées publiées par l'opérateur, **`TripUpdate`** fournit des mises à jour de course et de passage, **`Alert`** fournit des alertes. Vérifier que les identifiants se rattachent bien au GTFS de la même version. [Documentation nationale des formats temps réel](https://doc.transport.data.gouv.fr/type-donnees/operateurs-de-transport-regulier-de-personnes/administration-des-donnees-transport-collectif/publier-des-donnees-temps-reel/temps-reel-des-transports-en-commun)

## Projets de référence et réutilisation

### Paris Viz — code MIT, extraction GTFS et replay

- [Utilitaires GTFS](https://github.com/lematty/paris-viz/blob/bff8c8e/packages/gtfs/src/index.ts). Lecture des CSV depuis le ZIP en flux, gestion des dates de service, distance de Haversine et simplification de géométrie.
- [Préparation du replay](https://github.com/lematty/paris-viz/blob/bff8c8e/apps/site/scripts/build-flow-data.ts). Construit un jour de semaine, un samedi et un dimanche. Un passage sur `stop_times.txt` suffit pour les courses des trois jours. Pour le rail, projette les arrêts dans l'ordre sur le tracé et répartit les horaires sur la distance parcourue. Retour aux segments droits si le tracé est inutilisable. Pour les bus, leur replay utilise des segments droits entre arrêts. Le projet de l'équipe devrait préférer les tracés de rue disponibles.
- [Composant FlowMap](https://github.com/lematty/paris-viz/blob/bff8c8e/apps/site/src/components/FlowMap.tsx) et [documentation de Flux](https://github.com/lematty/paris-viz/blob/bff8c8e/docs/flux.md). Les points horodatés du rail sont stockés en Float32. Les bus utilisent des positions quantifiées et des blocs horaires. Le navigateur limite les blocs chargés autour de l'heure courante et deck.gl anime les trajets.
- [Préparation du bâti](https://github.com/lematty/paris-viz/blob/bff8c8e/apps/site/scripts/build-vertige-data.ts). La vue de bâtiments IGN est une chaîne distincte du replay. Dans le MVP, les tuiles MapLibre suffisent à réunir bâti et véhicules.
- La [licence MIT](https://github.com/lematty/paris-viz/blob/bff8c8e/LICENSE) permet d'adapter le code en conservant la notice de copyright et la licence. Les données et tuiles restent soumises aux conditions de leurs producteurs.

### TinyTrains — référence pour le direct et plusieurs villes

- [Client PRIM](https://github.com/liminalapps/tinytrains/blob/5598ced/server/adapters/paris/prim.ts). Fait des appels SIRI Lite `estimated-timetable` par ligne avec la clé côté serveur. Extrait les passages enregistrés et estimés, normalise les références et gère le cache, les erreurs, les limites de débit et l'expiration. Leur code peut rafraîchir une ligne après deux minutes et écarte les données après cinq minutes. Calibrer nos valeurs sur les droits d'accès et les mesures de notre flux.
- [Adaptateur Paris](https://github.com/liminalapps/tinytrains/blob/5598ced/server/adapters/paris/index.ts). Cherche des courses GTFS compatibles sur la même ligne avec les arrêts dans le bon ordre, compare les horaires et attribue une prévision à une seule course. Mémorise le lien référence PRIM ↔ course GTFS entre rafraîchissements. Fusionne les horaires, calcule le retard et écarte les annulations rapprochées.
- [État commun](https://github.com/liminalapps/tinytrains/blob/5598ced/shared/types.ts), [mouvement](https://github.com/liminalapps/tinytrains/blob/5598ced/src/engine/trains.ts) et [modèles Three.js](https://github.com/liminalapps/tinytrains/blob/5598ced/src/engine/stockModel.ts). Chaque ville alimente un modèle commun. L'animation progresse sur le tracé entre deux prévisions. Si un recalage du passage placerait le véhicule derrière sa position affichée, le rendu le fait patienter.
- Le dépôt est public. Aucune licence générale de réutilisation du code et des modèles n'a été trouvée dans la révision inspectée. Reproduire les principes avec notre propre code. Obtenir une autorisation avant de reprendre le code ou les modèles.

### ScanPaname et IGN

- [ScanPaname, explication de la méthode](https://scanpaname.com/guides/position-des-rames). L'auteur indique utiliser les horaires IDFM puis interroger PRIM environ chaque minute. Les positions des rames sont estimées entre arrêts. Aucun dépôt public n'a été trouvé lors de la recherche. Les [mentions du site](https://scanpaname.com/mentions-legales) donnent les sources publiques, à récupérer auprès des producteurs.
- [Atelier IGN iTowns](https://github.com/IGNF/TP_iTowns). Alternative au fond MapLibre si l'équipe privilégie un globe IGN. Les étapes 03 et 04 montrent le réseau et les bâtiments 3D. Le dépôt déclare MIT. Vérifier les droits de chaque jeu de données et modèle tiers avant intégration.

## Architecture proposée

```text
GTFS ZIP ──→ préparation des courses, calendriers, arrêts et tracés
PRIM / GTFS-RT ──→ collecteur serveur ──→ adaptateur de la ville
                             ↓
                  état véhicules et alertes
                         ↓           ↓
                 carte MapLibre    Mistral
```

**Référentiel statique.** Indexer lignes, courses, séquences d'arrêt et géométrie par réseau. Précalculer la distance cumulée le long des tracés et la position des arrêts sur ces tracés. Gérer les exceptions de calendrier et les heures GTFS après 24 h. Utiliser le jour de service et le fuseau de l'opérateur pour convertir les horaires. Pour Paris, tester le passage de minuit et les changements d'heure en Europe/Paris.

**Collecte.** Un collecteur par source garde le dernier état valide et son horodatage. Dédupliquer les appels upstream entre utilisateurs. Appliquer le quota du producteur, gérer délais, erreurs et reprise. Garder `PRIM_KEY` et `MISTRAL_API_KEY` côté serveur. Mesurer les courses rapprochées, les ambiguïtés et l'âge des données. Démarrer avec des appels HTTP périodiques et un petit cache. Les flux officiels suffisent pour cette approche.

**Rapprochement.** Préférer un identifiant de course partagé quand le flux le permet. Sinon, mapper les identifiants de ligne et d'arrêt, filtrer par jour de service et sens, comparer la séquence des arrêts et les heures théoriques. Garder une association stable pour la durée de la course, traiter les annulations explicites et garder les cas ambigus au statut théorique. L'absence de correspondance peut aussi venir d'une couverture partielle ou d'une version GTFS différente.

**Position estimée.** Entre un départ à l'heure `t0` et l'arrivée suivante à `t1`, interpoler la distance le long du tracé selon la fraction de temps écoulé, bornée de 0 à 1. Pendant le temps d'arrêt, garder le véhicule à l'arrêt. En cas de recalage tardif, maintenir une progression visuelle cohérente sur le même trajet et repositionner proprement si l'identité ou le tracé change. Les coordonnées directes méritent un chemin distinct et un indicateur de fraîcheur propre.

**Contrat de données minimal.** Clé stable composée du réseau, du jour de service et de l'identifiant de course quand disponible. Champs utiles : `cityId`, `networkId`, `vehicleId`, `tripId`, `routeId`, `mode`, `destination`, `shapeId`, prochain arrêt, retard, `source`, `observedAt` et `receivedAt`. Ajouter soit des coordonnées WGS84 `[longitude, latitude]` et éventuellement un cap, soit une liste ordonnée de passages horodatés. Exposer côté carte un indicateur parmi **position publiée**, **position estimée**, **horaire théorique** et **données périmées**. Conserver les identifiants source pour diagnostiquer les écarts.

**Affichage.** Charger les tracés indépendamment des mises à jour des véhicules. Utiliser une couche géographique pour les véhicules et interpoler côté navigateur. Pour un petit nombre de véhicules, une couche MapLibre suffit. Mesurer les performances avant d'ajouter le binaire, les blocs horaires ou les modèles Three.js.

**Mistral.** Pour « Quelles lignes sont perturbées près d'ici ? », chercher côté serveur les alertes actives des lignes proches, avec leur source et leur dernière mise à jour. Transmettre ces données au modèle pour le résumé. Utiliser les identifiants des alertes et lignes réellement récupérées pour le surlignage. Si le flux d'alertes est indisponible, afficher cet état. Stocker la clé comme indiqué dans le README.

## Ordre de réalisation et critères de démo

| Étape | Résultat vérifiable |
| --- | --- |
| 1. Carte et une ligne | Paris s'ouvre en 3D. Le tracé, les arrêts et une course issue du GTFS apparaissent. Le véhicule suit le tracé, avec son état théorique affiché |
| 2. Temps réel | Sur un exemple vérifié, PRIM change une heure de passage. La bonne course est mise à jour, conserve son identité et reste sur son tracé. Tester un retard qui augmente, une annulation, une correspondance ambiguë et un flux expiré |
| 3. Deuxième ville | La même carte et la même fiche affichent une autre ville en changeant de source. Les positions publiées et estimées portent des libellés différents |
| 4. Alertes et Mistral | La réponse cite les lignes réellement concernées et la carte surligne ces lignes. Le mode replay montre sa date et son heure et reproduit le parcours si le direct est indisponible |

Décisions encore ouvertes : première ligne parisienne, deuxième ville, cadence de collecte et précision de la carte. Choisir la première ligne après avoir vérifié des exemples de GTFS et de PRIM. Choisir la seconde après un test du rapprochement GTFS/GTFS-RT, de la présence des coordonnées et de la fraîcheur des données.

## État du prototype livré

- Le serveur local `app.py` et la carte `web/index.html` couvrent le tram **T6**, Châtillon–Montrouge ↔ Viroflay. La carte utilise MapLibre et OpenFreeMap. Le parcours et les arrêts proviennent du ZIP GTFS officiel.
- L'adaptateur consulte `EstimatedTimetable` pour la ligne PRIM `STIF:Line::C01794:` et rapproche les passages de la course GTFS `IDFM:C01794` correspondante par séquence d'arrêts et proximité des horaires. La couleur distingue les positions estimées à partir de PRIM du mouvement aux horaires théoriques.
- Le panneau Info Trafic utilise [Navitia Info Trafic v2](https://prim.iledefrance-mobilites.fr/fr/apis/idfm-navitia-line_reports-v2), avec une requête ciblée sur `line:IDFM:C01794`. Le bouton Mistral résume les messages reçus côté serveur. Les clés restent dans le `.env` local.
- Lors de la validation locale du 5 décembre 2026, le ZIP a fourni 7 tracés et 42 points d'arrêt pour le T6. Un instantané dans la fenêtre de collecte a fourni 10 courses recalées et 8 courses aux horaires théoriques. Les API PRIM et le résumé Mistral ont répondu, et la carte a affiché les positions estimées. Les nombres varient selon l'heure et la couverture.
- Certains messages d'accessibilité publiés par PRIM sont marqués actifs alors que leur texte mentionne une échéance passée. Le prototype vérifie le statut et les périodes structurées de l'API. Une validation supplémentaire est nécessaire avant de présenter ces messages comme des incidents confirmés en cours.
- L'application est locale et la couverture reste limitée au T6. Les étapes suivantes sont d'étendre le rapprochement à davantage de lignes, de fiabiliser la fraîcheur des alertes, puis d'ajouter la deuxième ville et le replay.

Pour reproduire la démo, suivre le [README](README.md) et télécharger le [ZIP GTFS IDFM](https://eu.ftp.opendatasoft.com/stif/GTFS/IDFM-gtfs.zip). Chaque coéquipier utilise ses propres clés. Le dépôt contient le code et la documentation.

## ClickHouse et vue Paris

La base partagée `mobilite` contient le ZIP IDFM d’origine et ses 14 fichiers importés, soit 18 323 406 lignes au total pour le fichier vérifié. Chaque import est identifié par la somme SHA-256 de son archive. Les tables `gtfs_*` gardent les champs sources et leur numéro de ligne.

Le collecteur global `import_clickhouse.py --watch-prim 180` archive les réponses PRIM et écrit les passages dans `prim_calls`. Le serveur publie une vue des départs à Paris et en proche couronne via `/paris`. Elle rapproche les références PRIM des arrêts et lignes du GTFS, y compris les zones d’arrêt ferroviaires `monomodalStopPlace`. Elle affiche les arrêts avec des prévisions, pas la position des véhicules. Le mouvement sur tracé reste validé sur le T6. Le collecteur doit être hébergé pour continuer au-delà d'une session locale.

### Positions mesurées et incidents

Pour afficher un véhicule sans interpolation, il faut une source qui publie un identifiant véhicule, des coordonnées et l'heure de mesure, par exemple GTFS-RT VehiclePosition ou SIRI VehicleMonitoring. Avec le jeton du projet, les deux points d'accès testés ont répondu HTTP 403. La requête publique PRIM EstimatedTimetable renvoie des prévisions de passage. Elle alimente la carte des arrêts et le prototype d'estimation du T6. Le suivi mesuré sur Paris dépend d'un accès opérateur et des droits d'affichage correspondants.

La vue Paris relie chaque prochain passage à une ligne. Son bouton Info trafic consulte les messages officiels de cette ligne via Navitia Info Trafic v2 et indique quand la source est indisponible. Les incidents et les positions viennent de sources distinctes.

### Animation multimodale à Paris

La vue `/paris` affiche les véhicules rapprochés avec suffisamment de confiance depuis le dernier instantané PRIM global. Le serveur lit les courses actives, les calendriers et les tracés dans ClickHouse, regroupe les rapprochements par ligne et projette les arrêts sur le bon tracé. Le navigateur anime ensuite selon la distance parcourue et l'heure de passage. Un clic sur un véhicule affiche son trajet et les messages officiels de la ligne. Les véhicules visibles sont des positions estimées. Une capture trop ancienne suspend le suivi et les correspondances ambiguës sont omises. La vue des arrêts reste disponible en cochant « Afficher les arrêts ».
