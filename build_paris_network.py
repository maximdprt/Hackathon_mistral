"""Build the Paris map overlay from the same IDFM GTFS archive as the timetable."""
import csv
import gzip
import io
import json
import sys
import zipfile
from collections import defaultdict
from pathlib import Path


def build(archive, bounds=(2.20, 48.795, 2.49, 48.925)):
    def rows(name):
        return csv.DictReader(io.TextIOWrapper(archive.open(name + ".txt"), encoding="utf-8-sig"))

    routes = {r["route_id"]: r for r in rows("routes")}
    shape_routes = defaultdict(set)
    for trip in rows("trips"):
        shape_routes[trip.get("shape_id", "")].add(trip["route_id"])
    paths = defaultdict(list)
    if "shapes.txt" in archive.namelist():
        for p in rows("shapes"):
            x, y = float(p["shape_pt_lon"]), float(p["shape_pt_lat"])
            if bounds is None or bounds[0] <= x <= bounds[2] and bounds[1] <= y <= bounds[3]:
                paths[p["shape_id"]].append((int(p["shape_pt_sequence"]), round(x, 5), round(y, 5)))
    if bounds is None:
        trips = {t["trip_id"]: t["route_id"] for t in rows("trips") if t.get("shape_id") not in paths}
        if trips:
            stops = {p["stop_id"]: (float(p["stop_lon"]), float(p["stop_lat"]))
                     for p in rows("stops") if p.get("stop_lon") and p.get("stop_lat")}
            patterns = defaultdict(list)
            for call in rows("stop_times"):
                if call["trip_id"] in trips and call["stop_id"] in stops:
                    patterns[call["trip_id"]].append((int(call["stop_sequence"]), *stops[call["stop_id"]]))
            for trip, points in patterns.items():
                shape = ("stops", trip)
                paths[shape] = points
                shape_routes[shape].add(trips[trip])
    lines = defaultdict(list)
    seen = defaultdict(set)
    for shape, points in paths.items():
        points.sort()
        for route in shape_routes[shape]:
            run = []
            for (i, *a), (j, *b) in zip(points, points[1:]):
                edge = tuple(sorted((tuple(a), tuple(b))))
                if (bounds is not None and j != i + 1) or a == b or edge in seen[route]:
                    if run:
                        lines[route].append(run)
                        run = []
                    continue
                seen[route].add(edge)
                if not run:
                    run.append(a)
                run.append(b)
            if run:
                lines[route].append(run)
    features = []
    for key, coordinates in lines.items():
        r = routes[key]
        props = dict(id=key.split(":")[-1], line=r.get("route_short_name") or r.get("route_long_name") or key, color="#" + (r.get("route_color") or "64748b"),
                     mode={"0":"tram","1":"metro","2":"rail","3":"bus"}.get(r["route_type"], "other"))
        features.append(dict(type="Feature", properties=props, geometry=dict(type="MultiLineString", coordinates=coordinates)))
    return dict(type="FeatureCollection", features=features)


if __name__ == "__main__":
    with zipfile.ZipFile(sys.argv[1]) as archive:
        data = build(archive)
    target = Path(__file__).parent / "web/paris-network.json.gz"
    target.write_bytes(gzip.compress(json.dumps(data, separators=(",", ":")).encode(), mtime=0))
    print(len(data["features"]), "lignes")
