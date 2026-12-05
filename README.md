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
