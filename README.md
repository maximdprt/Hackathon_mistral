# Hackathon Mistral

Projet de l'équipe pour le hackathon Mistral AI.

## Démarrage

```bash
git clone https://github.com/maximdprt/Hackathon_mistral.git
cd Hackathon_mistral
```

## Clé API Mistral

Chacun crée sa clé sur https://console.mistral.ai/ et la met dans un fichier `.env` à la racine (jamais commité) :

```
MISTRAL_API_KEY=ta_cle_ici
```

## Règles de collaboration

- Ne jamais pousser directement sur `main` : créer une branche par fonctionnalité
  ```bash
  git checkout -b feature/nom-de-la-feature
  git push -u origin feature/nom-de-la-feature
  ```
- Ouvrir une Pull Request sur GitHub et la faire relire par un autre membre avant de merger
- Faire `git pull origin main` régulièrement pour rester à jour
- Ne jamais commiter de secrets (`.env`, clés API)

## Trajet intelligent (forecast, then prescribe)

Ouvrir http://127.0.0.1:8765/ après `python app.py`. Dans le chat : « De Gare de l'Est à La Défense vers 18h, le plus fiable possible ». Mistral Large 4 extrait les paramètres en function calling (repli regex), l'algorithme `trip.py` calcule 3 options, l'humain valide (jeton d'approbation obligatoire côté serveur), puis la vue immersive `web/trajet_immersif.html` démarre.

Algorithme : Dijkstra sur des états (station, ligne), correspondance = 4 min, contrainte de places (q10 < 1 → +15 min). Coût d'un segment : RAPIDE = q50, FIABLE = q50 + (q90 − q50), CONFORT = q50 × (1 + 1,5 × occupation). Recommandation = argmin(ETA q50 + 0,5 × (ETA q90 − ETA q50) + 5 × occupation).

Honnêteté : les quantiles par segment viennent pour l'instant d'une baseline saisonnière étiquetée dans l'UI (Timestral n'était pas installable sur ce poste à temps), le graphe compte 12 stations et 20 segments, la traçabilité Langfuse n'est pas encore branchée (spans renvoyés dans la réponse `trace`), et le badge Starlink est une simulation de connectivité, pas de l'imagerie.

![Trajet mobile](docs/img/trajet_mobile.png) ![Vue immersive](docs/img/trajet_immersif.png)

## Lancer Paris 3D + transports en direct (branche maxim)

Carte 3D de Corentin (`paris3d/`) avec les transports de Clément (`app.py`) et les modèles GLB (`paris3d/public/models/`).

```bash
# 1. .env à la racine (voir .env.example) : PRIM_KEY, MISTRAL_API_KEY, CLICKHOUSE_*
# 2. Collecteur PRIM (UNE seule instance pour toute l'équipe, capture toutes les 3 min)
python import_clickhouse.py --watch-prim 180
# 3. Backend transports (http://127.0.0.1:8765)
python app.py
# 4. Carte 3D (http://127.0.0.1:5173, proxy /api -> 8765)
cd paris3d && npm install && npm run dev
```

L'écran de chargement attend la carte, les modèles 3D, le réseau et les véhicules. Ensuite, tout est prêt : les véhicules sont précalculés en continu par `app.py`.

## Équipe

| Nom | Rôle |
|-----|------|
|     |      |

## Stack

À définir.

## Prototype du tram T6

Avec Python 3.10+ et le ZIP GTFS IDFM dans `~/Downloads/IDFM-gtfs.zip` :

```bash
python3 app.py
```

Ouvrir [la carte locale](http://127.0.0.1:8765). Le premier démarrage lit le ZIP et prépare le réseau T6. Pour utiliser un autre emplacement, ajouter `GTFS_ZIP=/chemin/IDFM-gtfs.zip` au fichier `.env`. Le fond OpenFreeMap et les services PRIM et Mistral nécessitent Internet.

Définir `PRIM_KEY` pour les prévisions et les alertes, puis `MISTRAL_API_KEY` pour le bouton de résumé. Les positions violettes sont estimées à partir des passages PRIM. Les positions grises suivent les horaires du ZIP. La carte ne couvre que le T6 dans cette version.

## ClickHouse partagé

Renseigner dans le `.env` local `CLICKHOUSE_URL` (adresse HTTPS du service), `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD` et `CLICKHOUSE_DATABASE=mobilite`. Le service de l'équipe a été joignable en HTTPS sur le port 443.

```bash
python3 import_clickhouse.py --check
python3 import_clickhouse.py
python3 import_clickhouse.py --prim
```

L'import stocke le ZIP original en blocs dans `gtfs_archives`, puis chaque fichier GTFS dans sa propre table `gtfs_*`. Les imports sont identifiés par la somme SHA-256 du ZIP et la vérification des lignes permet de reprendre les fichiers déjà chargés. Les tables GTFS conservent les valeurs source sous forme de chaînes, notamment les heures de service après minuit. La commande `--prim` enregistre une capture de la requête globale IDFM pour toutes les lignes couvertes. Elle peut être relancée au rythme autorisé par le quota PRIM.

Pour une collecte continue, démarrer une seule instance du collecteur :

```bash
python3 import_clickhouse.py --watch-prim 180
```

Cette cadence représente jusqu’à 480 appels par jour pour le flux global. Vérifier la consommation et le quota sur PRIM si la cadence ou le nombre de collecteurs change. Tant que le processus tourne, chaque réponse est historisée dans ClickHouse.

Les instantanés bruts sont dans `realtime_snapshots`. Les passages extraits sont dans `prim_calls` et conservent les références de ligne, de course et d’arrêt et les heures fournies par PRIM. Pour compter les lignes couvertes par mode dans le dernier instantané complet :

```sql
SELECT mode, uniqExact(line_ref) AS lignes, count() AS passages
FROM mobilite.prim_calls FINAL
WHERE snapshot_id = (
    SELECT snapshot_id
    FROM mobilite.realtime_snapshots
    WHERE source = 'prim_estimated_timetable'
    ORDER BY observed_at DESC
    LIMIT 1
)
GROUP BY mode
ORDER BY mode;
```

La vue Paris rattache le flux PRIM global aux courses GTFS de chaque ligne et anime les positions estimées sur les tracés. La première préparation de l’état des véhicules peut prendre une vingtaine de secondes.

Ouvrir [la vue Paris](http://127.0.0.1:8765/paris) pour afficher les points d’arrêt avec des passages prévus dans l’heure sur Paris et sa proche couronne. Cette vue lit la dernière capture complète dans ClickHouse et permet de filtrer par mode. Elle affiche les véhicules dont la course a été rapprochée et anime leurs positions estimées sur les tracés GTFS. Un clic montre le trajet et les alertes officielles de la ligne. Cocher « Afficher les arrêts » pour consulter les prochains passages.
