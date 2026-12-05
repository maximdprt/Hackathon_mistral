"""Estimate vehicle positions for the Paris map using the complete GTFS and PRIM."""
from collections import defaultdict
from datetime import datetime, timedelta
from functools import lru_cache
import json
import re
import time

from app import PARIS, journeys, reconcile, service_time, stop_key, unwrap


def rows(ch, query):
    return [json.loads(row) for row in ch.query(query + " FORMAT JSONEachRow").splitlines()]


def identifier_list(values):
    if any(not re.fullmatch(r"[a-zA-Z0-9_:.\-]+", value) for value in values):
        raise ValueError("Identifiant GTFS inattendu.")
    return "(" + ",".join(f"'{value}'" for value in values) + ")"


def line_code(journey):
    match = re.search(r"C[0-9]{5}", unwrap(journey.get("LineRef")))
    return match.group() if match else None


def route_mode(journey, gtfs_type):
    mode = journey.get("VehicleMode")
    if isinstance(mode, list):
        mode = mode[0] if mode else None
    mode = unwrap(mode)
    if mode in {"bus", "metro", "tram", "rail"}:
        return mode
    return {"0": "tram", "1": "metro", "2": "rail", "3": "bus"}.get(gtfs_type, "other")


@lru_cache(maxsize=120_000)
def point_index(shape, stop):
    lon, lat = stop
    return min(range(len(shape)), key=lambda idx: ((shape[idx][0] - lon) * .66)**2 + (shape[idx][1] - lat)**2)


def timeline_for(trip, day, shape):
    timeline = []
    prior = 0
    for _, stop, name, lon, lat, arrival, departure in trip["calls"]:
        if lon is None or lat is None:
            continue
        coords = (lon, lat)
        idx = point_index(shape, coords)
        if idx < prior:
            # Search forward on loops, where a physical stop can occur twice.
            idx = min(range(prior, len(shape)),
                      key=lambda i: ((shape[i][0] - lon) * .66)**2 + (shape[i][1] - lat)**2)
        x, y = shape[idx]
        if ((x - lon) * .66)**2 + (y - lat)**2 > .002**2:
            continue
        prior = idx
        a = service_time(day, arrival or departure)
        d = service_time(day, departure or arrival)
        if a is not None and d is not None:
            timeline.append({"stop": stop_key(stop), "name": name, "arrival": a, "departure": d, "point": idx})
    return timeline


def timetable(ch, version, day, now, routes):
    date_key = day.strftime("%Y%m%d")
    weekday = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")[day.weekday()]
    local = datetime.fromtimestamp(now, PARIS).replace(tzinfo=None)
    midnight = datetime.combine(day, datetime.min.time())
    second = int((local - midnight).total_seconds())
    bounds = (max(0, second - 1200), max(0, second + 1200))

    def clock(value):
        return f"{value // 3600:02}:{value // 60 % 60:02}:{value % 60:02}"

    feed = f"_feed_version = '{version}'"
    return rows(ch, f"""
        WITH (SELECT groupUniqArray(service_id) FROM {ch.db}.gtfs_calendar FINAL
              WHERE {feed} AND {weekday} = '1' AND start_date <= '{date_key}' AND end_date >= '{date_key}') AS normal,
             (SELECT groupUniqArray(service_id) FROM {ch.db}.gtfs_calendar_dates FINAL
              WHERE {feed} AND date = '{date_key}' AND exception_type = '1') AS added,
             (SELECT groupUniqArray(service_id) FROM {ch.db}.gtfs_calendar_dates FINAL
              WHERE {feed} AND date = '{date_key}' AND exception_type = '2') AS removed,
             active AS (
                SELECT trip_id, route_id, shape_id, trip_headsign FROM {ch.db}.gtfs_trips FINAL
                WHERE {feed} AND route_id IN {identifier_list(routes)} AND shape_id != ''
                  AND (has(normal, service_id) OR has(added, service_id)) AND NOT has(removed, service_id)
             ),
             stops AS (
                SELECT stop_id, stop_name, toFloat64OrNull(stop_lon) AS lon, toFloat64OrNull(stop_lat) AS lat
                FROM {ch.db}.gtfs_stops FINAL WHERE {feed}
             )
        SELECT t.trip_id AS id, t.route_id AS route, t.shape_id AS shape, t.trip_headsign AS destination,
               arraySort(x -> x.1, groupArray((toUInt32OrZero(c.stop_sequence), c.stop_id,
                   s.stop_name, s.lon, s.lat, c.arrival_time, c.departure_time))) AS calls
        FROM {ch.db}.gtfs_stop_times AS c FINAL
        INNER JOIN active AS t ON c.trip_id = t.trip_id
        LEFT JOIN stops AS s ON c.stop_id = s.stop_id
        WHERE c._feed_version = '{version}'
        GROUP BY t.trip_id, t.route_id, t.shape_id, t.trip_headsign
        HAVING minIf(c.departure_time, c.departure_time != '') <= '{clock(bounds[1])}'
           AND maxIf(c.arrival_time, c.arrival_time != '') >= '{clock(bounds[0])}'
           AND countIf(s.lon BETWEEN 2.22 AND 2.48 AND s.lat BETWEEN 48.80 AND 48.92) > 0
    """)


def replay_range(ch):
    """Captures PRIM disponibles pour le replay, jour par jour (heure de Paris)."""
    days = rows(ch, f"""SELECT toString(toDate(observed_at, 'Europe/Paris')) AS day,
        toUnixTimestamp(min(observed_at)) AS start, toUnixTimestamp(max(observed_at)) AS end, count() AS count
        FROM {ch.db}.realtime_snapshots WHERE source = 'prim_estimated_timetable'
        GROUP BY day ORDER BY day""")
    return {"days": days, "now": time.time()}


def snapshot(ch, at=None):
    """Véhicules estimés à partir de la dernière capture PRIM, ou, avec at (horodatage Unix),
    de la capture la plus récente avant cet instant (replay)."""
    replay = at is not None
    now = float(at) if replay else time.time()
    before = f"AND observed_at <= toDateTime64({int(now)}, 3, 'UTC')" if replay else ""
    data = rows(ch, f"""SELECT payload, toUnixTimestamp(observed_at) AS captured
        FROM {ch.db}.realtime_snapshots FINAL WHERE source = 'prim_estimated_timetable' {before}
        ORDER BY observed_at DESC LIMIT 1""")
    if replay and (not data or now - data[0]["captured"] > 420):
        # Trou dans la collecte : le replay démarre à la capture suivante (30 min au plus tard)
        after = rows(ch, f"""SELECT payload, toUnixTimestamp(observed_at) AS captured
            FROM {ch.db}.realtime_snapshots FINAL WHERE source = 'prim_estimated_timetable'
              AND observed_at > toDateTime64({int(now)}, 3, 'UTC') AND observed_at <= toDateTime64({int(now) + 1800}, 3, 'UTC')
            ORDER BY observed_at ASC LIMIT 1""")
        if after:
            data, now = after, float(after[0]["captured"])
    # Stale predictions should never keep a vehicle moving.
    if not data or now - data[0]["captured"] > 420:
        return {"vehicles": [], "shapes": {}, "updatedAt": data[0]["captured"] if data else None, "now": now, "replay": replay}
    captured = data[0]["captured"]
    timetable_data = json.loads(data[0]["payload"])
    by_route = defaultdict(list)
    for journey in journeys(timetable_data):
        code = line_code(journey)
        if code:
            by_route[f"IDFM:{code}"].append(journey)
    if not by_route:
        return {"vehicles": [], "shapes": {}, "updatedAt": captured, "now": now if replay else time.time(), "replay": replay}
    version_rows = rows(ch, f"""SELECT feed_version FROM {ch.db}.gtfs_imports FINAL
        WHERE member IN ('trips.txt','stop_times.txt','shapes.txt','stops.txt','routes.txt','calendar.txt','calendar_dates.txt')
        GROUP BY feed_version HAVING uniqExact(member) = 7 ORDER BY max(imported_at) DESC LIMIT 1""")
    if not version_rows:
        raise ValueError("Référentiel GTFS complet indisponible.")
    version = version_rows[0]["feed_version"]
    if not re.fullmatch(r"[a-f0-9]{64}", version):
        raise ValueError("Version GTFS invalide.")
    day = datetime.fromtimestamp(now, PARIS).date()
    dates = [day]
    hour = datetime.fromtimestamp(now, PARIS).hour
    if hour < 6:
        dates.insert(0, day - timedelta(days=1))
    if hour >= 23:
        dates.append(day + timedelta(days=1))
    candidates = [(date, trip) for date in dates for trip in timetable(ch, version, date, now, list(by_route))]
    if not candidates:
        return {"vehicles": [], "shapes": {}, "updatedAt": captured, "now": now if replay else time.time(), "replay": replay}
    ids = list({trip["shape"] for _, trip in candidates})
    route_list = list({trip["route"] for _, trip in candidates})
    details = {row["route_id"]: row for row in rows(ch, f"""SELECT route_id, route_short_name, route_type
        FROM {ch.db}.gtfs_routes FINAL WHERE _feed_version = '{version}' AND route_id IN {identifier_list(route_list)}""")}
    shapes = {}
    for start in range(0, len(ids), 300):
        for row in rows(ch, f"""SELECT shape_id,
            arrayMap(x -> (x.2, x.3), arraySort(x -> x.1, groupArray((
               toUInt32OrZero(shape_pt_sequence), toFloat64OrZero(shape_pt_lon), toFloat64OrZero(shape_pt_lat)
            )))) AS points FROM {ch.db}.gtfs_shapes FINAL
            WHERE _feed_version = '{version}' AND shape_id IN {identifier_list(ids[start:start + 300])}
            GROUP BY shape_id"""):
            if len(row["points"]) >= 2:
                shapes[row["shape_id"]] = tuple(map(tuple, row["points"]))
    trips_by_route = defaultdict(list)
    for date, trip in candidates:
        shape = shapes.get(trip["shape"])
        if not shape:
            continue
        timeline = timeline_for(trip, date, shape)
        if len(timeline) < 2 or timeline[0]["point"] == timeline[-1]["point"]:
            continue
        route = details.get(trip["route"], {})
        trips_by_route[trip["route"]].append({
            "id": f"{date:%Y%m%d}/{trip['id']}", "destination": trip["destination"], "shape": trip["shape"],
            "calls": timeline, "source": "schedule", "line_id": trip["route"].split(":")[-1],
            "line": route.get("route_short_name") or trip["route"],
            "mode": route_mode(by_route[trip["route"]][0], route.get("route_type")),
        })
    vehicles = []
    matches = {} if replay else None  # le replay ne touche pas la mémoire d'associations du direct
    for route, trips in trips_by_route.items():
        vehicles.extend(v for v in reconcile(trips, by_route[route], now, matches)
                        if v["source"] == "estimated" and v["calls"][0]["arrival"] <= now + 90
                        and v["calls"][-1]["departure"] >= now - 15)
    used = {v["shape"] for v in vehicles}
    return {"vehicles": vehicles, "shapes": {key: shapes[key] for key in used}, "updatedAt": captured,
            "now": now if replay else time.time(), "replay": replay}
