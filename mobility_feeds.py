"""Status for the additional mobility feeds configured by the operator."""
import json
from concurrent.futures import ThreadPoolExecutor
from urllib.request import Request, urlopen

FEEDS = (
    ("SNCF · départs et retards", "SNCF_TRIP_UPDATES_URL"),
    ("SNCF · alertes", "SNCF_SERVICE_ALERTS_URL"),
    ("Nantes · départs et retards", "NAOLIB_TRIP_UPDATES_URL"),
    ("Nantes · alertes", "NAOLIB_SERVICE_ALERTS_URL"),
    ("Lille · départs et retards", "ILEVIA_TRIP_UPDATES_URL"),
    ("Toulouse · départs et alertes", "TISSEO_REALTIME_URL"),
    ("Nantes · vélos", "NAOLIB_GBFS_URL"),
)


def status(setting):
    def get(url):
        return urlopen(Request(url, headers={"User-Agent": "CityFlow/1.0"}), timeout=10)

    def check(feed):
        name, key = feed
        url = setting(key)
        if not url:
            return {"name": name, "detail": "URL à configurer"}
        try:
            with get(url) as response:
                if key != "NAOLIB_GBFS_URL":
                    if not response.read(1):
                        return {"name": name, "detail": "Réponse vide"}
                    return {"name": name, "detail": "Flux GTFS-RT accessible"}
                discovery = json.load(response)["data"]["feeds"]
            url = next(feed["url"] for feed in discovery if feed["name"] == "station_status")
            with get(url) as response:
                stations = json.load(response)["data"]["stations"]
            available = sum(int(s.get("num_vehicles_available", s.get("num_bikes_available", 0))) for s in stations if s.get("is_renting"))
            return {"name": name, "detail": f"{available} vélos disponibles · {len(stations)} stations"}
        except (OSError, ValueError, KeyError, StopIteration, TypeError) as error:
            code = getattr(error, "code", None)
            return {"name": name, "detail": f"HTTP {code}" if code else "Flux indisponible"}

    with ThreadPoolExecutor(max_workers=len(FEEDS)) as pool:
        feeds = list(pool.map(check, FEEDS))
    for name, keys in (
        ("OpenSky · positions des avions", ("OPENSKY_CLIENT_ID", "OPENSKY_CLIENT_SECRET")),
        ("FlightAware · arrivées et départs", ("FLIGHTAWARE_API_KEY",)),
    ):
        detail = "Identifiants configurés · collecte à brancher" if all(setting(k) for k in keys) else "Identifiants API à renseigner"
        feeds.append({"name": name, "detail": detail})
    return feeds


def read_url(url):
    with urlopen(Request(url, headers={"User-Agent": "CityFlow/1.0"}), timeout=12) as response:
        return response.read()


CITY_FEEDS = {
    "lyon": "Lyon · véhicules",
    "rennes": "Rennes · véhicules",
    "bordeaux": "Bordeaux · véhicules",
    "nice": "Nice · véhicules",
    "montpellier": "Montpellier · véhicules",
}


def live_data(city, setting, resources=()):
    from datetime import datetime
    from google.protobuf.message import DecodeError
    from google.transit import gtfs_realtime_pb2

    positions, departures, messages, bikes, errors = [], [], [], [], []
    now = datetime.now().timestamp()
    keys = [city.upper() + "_" + suffix for suffix in ("VEHICLES_URL", "TRIP_UPDATES_URL", "SERVICE_ALERTS_URL")] if city in CITY_FEEDS else []
    keys += {
        "paris": ["SNCF_TRIP_UPDATES_URL", "SNCF_SERVICE_ALERTS_URL"],
        "nantes": ["NAOLIB_TRIP_UPDATES_URL", "NAOLIB_SERVICE_ALERTS_URL"],
        "lille": ["ILEVIA_TRIP_UPDATES_URL"],
        "toulouse": ["TISSEO_REALTIME_URL"],
    }.get(city, [])

    endpoints = [(key, setting(key)) for key in keys]
    if resources:
        endpoints.extend(("GTFS-RT", r["url"]) for r in resources
                         if r["format"] == "gtfs-rt" and r.get("available"))
    for key, url in endpoints[:8]:
        if not url:
            continue
        try:
            raw = read_url(url)
            if city == "lyon":
                delivery = json.loads(raw)["Siri"]["ServiceDelivery"]
                for frame in delivery.get("VehicleMonitoringDelivery", []):
                    for activity in frame.get("VehicleActivity", []):
                        journey = activity["MonitoredVehicleJourney"]
                        location = journey.get("VehicleLocation")
                        if not location:
                            continue
                        ref = journey.get("VehicleRef") or journey.get("FramedVehicleJourneyRef", {}).get("DatedVehicleJourneyRef")
                        if isinstance(ref, dict):
                            ref = ref.get("value")
                        observed = activity.get("RecordedAtTime")
                        stamp = datetime.fromisoformat(observed).timestamp() if observed else 0
                        if ref and stamp:
                            positions.append({"id": str(ref), "line": "", "coordinates": [float(location["Longitude"]), float(location["Latitude"])],
                                              "timestamp": stamp})
                continue
            feed = gtfs_realtime_pb2.FeedMessage.FromString(raw)
            for entity in feed.entity:
                if entity.HasField("vehicle") and entity.vehicle.HasField("position"):
                    vehicle = entity.vehicle
                    point = vehicle.position
                    positions.append({"id": vehicle.vehicle.id or entity.id, "line": vehicle.trip.route_id,
                                      "coordinates": [point.longitude, point.latitude],
                                      "timestamp": vehicle.timestamp or feed.header.timestamp})
                if entity.HasField("trip_update"):
                    update = entity.trip_update
                    for stop in update.stop_time_update:
                        event = stop.departure
                        if stop.stop_id and now <= event.time <= now + 3600:
                            departures.append({"line": update.trip.route_id, "stop": stop.stop_id,
                                               "time": event.time, "delay": event.delay if event.HasField("delay") else None})
                if entity.HasField("alert"):
                    alert = entity.alert
                    active = not alert.active_period or any((not period.start or period.start <= now) and
                                                             (not period.end or now <= period.end)
                                                             for period in alert.active_period)
                    if active and alert.header_text.translation:
                        messages.append(alert.header_text.translation[0].text)
        except (OSError, ValueError, KeyError, TypeError, DecodeError):
            errors.append(key)

    gbfs = setting("NAOLIB_GBFS_URL") if city == "nantes" else next(
        (r["url"] for r in resources if r["format"] == "gbfs" and r.get("available")), None)
    if gbfs:
        try:
            feeds = json.loads(read_url(gbfs))["data"]
            feeds = feeds.get("feeds") or next(iter(feeds.values()))["feeds"]
            urls = {feed["name"]: feed["url"] for feed in feeds}
            statuses = {str(s["station_id"]): s for s in json.loads(read_url(urls["station_status"]))["data"]["stations"]}
            for station in json.loads(read_url(urls["station_information"]))["data"]["stations"]:
                state = statuses.get(str(station["station_id"]))
                if not state:
                    continue
                bikes.append({"id": station["station_id"], "name": station["name"],
                              "coordinates": [station["lon"], station["lat"]],
                              "available": state.get("num_vehicles_available", state.get("num_bikes_available", 0)),
                              "docks": state.get("num_docks_available", 0)})
        except (OSError, ValueError, KeyError, TypeError, StopIteration):
            errors.append("GBFS")
    positions = [p for p in positions if 0 <= now - p["timestamp"] <= 300]
    departures.sort(key=lambda row: row["time"])
    return {"positions": positions, "departures": departures[:70], "alerts": list(dict.fromkeys(messages))[:10],
            "bikes": bikes, "errors": errors}
