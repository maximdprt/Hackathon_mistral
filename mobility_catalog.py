"""Public network resources configured for the map."""
import hashlib
import io
import json
from functools import lru_cache
from urllib.request import Request, urlopen
from zipfile import BadZipFile, ZipFile

from build_paris_network import build


def catalog(setting):
    networks = {}
    for resource in json.loads(setting("CITY_FLOW_NETWORK_FEEDS_JSON", "[]")):
        name = resource["network"]
        fmt = resource["format"]
        if fmt not in {"gtfs", "gtfs-rt", "gbfs", "siri", "siri lite"}:
            continue
        if not resource["url"].startswith("https://"):
            continue
        identity = hashlib.sha256(name.encode()).hexdigest()[:16]
        network = networks.setdefault(identity, {"id": identity, "name": name, "areas": set(), "resources": []})
        network["areas"].update(resource.get("areas", []))
        network["resources"].append(resource)
    return networks


@lru_cache(maxsize=12)
def load_gtfs(url):
    with urlopen(Request(url, headers={"User-Agent": "CityFlow/1.0"}), timeout=30) as response:
        limit = 100 * 1024 * 1024
        payload = response.read(limit + 1)
    if len(payload) > limit:
        raise ValueError("Archive GTFS trop volumineuse")
    try:
        with ZipFile(io.BytesIO(payload)) as archive:
            if sum(item.file_size for item in archive.infolist()) > 1024**3:
                raise ValueError("Archive GTFS trop volumineuse")
            return build(archive, bounds=None)
    except BadZipFile as error:
        raise ValueError("Archive GTFS invalide") from error


def overlay(network):
    for resource in sorted(network["resources"], key=lambda r: not r.get("available")):
        if resource["format"] != "gtfs":
            continue
        try:
            data = load_gtfs(resource["url"])
            if data["features"]:
                return data
        except (OSError, ValueError, KeyError):
            continue
    return {"type": "FeatureCollection", "features": []}
