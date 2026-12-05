# Paris 3D

Paris en 3D dans le navigateur : chaque bâtiment est extrudé à sa **hauteur réelle**, posé sur le **relief LiDAR**, avec les arbres de la ville en volume et un éclairage qui suit le soleil.

## Lancer

```bash
cd paris3d
npm install
npm run dev        # http://localhost:5173
```

- `?h=21.5` dans l'URL fige l'heure (sinon temps réel).
- La position de la caméra est conservée dans le `#hash` de l'URL, ce qui permet de partager une vue.

## Stack

| Rôle | Choix |
|------|-------|
| Rendu | MapLibre GL JS 6 (WebGL, `fill-extrusion`, terrain, ciel) |
| Données locales | PMTiles : un seul fichier par jeu de données, lu par requêtes HTTP Range, sans serveur de tuiles |
| Build | Vite + TypeScript |

## Données

| Couche | Source | Détail |
|--------|--------|--------|
| Bâtiments | Tuiles vectorielles **Plan IGN**, couche `bati_surf` (BD TOPO) | attributs `hauteur` et `alti_sol` ; ~90 % des bâtiments ont une hauteur mesurée, les autres une estimation selon leur type |
| Relief | **Mapterhorn** (terrarium, jusqu'au z17 sur Paris) | exagération réglable |
| Arbres | Open data Ville de Paris, *Les arbres* (~220 000) | tronc et houppier dimensionnés selon la hauteur et la circonférence |
| Plan CAD | `../paris/paris.dxf` (OSM) | routes, voies ferrées, eau |
| Tour Eiffel | modèle procédural (`src/eiffel.ts`) | remplace les 4 blocs BD TOPO |

Le DXF est en **UTM 31N** décalé d'une origine locale (415173.41, 5375958.99). Cette origine a été retrouvée par recalage sur les autoroutes OSM (écart médian ~2,8 m).

### Régénérer les fichiers PMTiles

```bash
npm run data          # les deux
npm run data:dxf      # public/data/paris-dxf.pmtiles   (~24 Mo)
npm run data:trees    # public/data/paris-trees.pmtiles (~15 Mo, téléchargement open data)
```

## Structure

```
src/main.ts      carte, interface, cycle jour/nuit, fiche bâtiment
src/style.ts     style MapLibre (couches, expressions de hauteur et de couleur)
src/palette.ts   palettes nuit / heure dorée / jour
src/sun.ts       position du soleil
src/eiffel.ts    tour Eiffel procédurale
scripts/         DXF → PMTiles, arbres → PMTiles, écriture PMTiles v3
```

## Licences

© IGN (Licence Ouverte), © contributeurs OpenStreetMap (ODbL), © Ville de Paris (ODbL), © Mapterhorn.
