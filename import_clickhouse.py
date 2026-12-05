"""Import the complete IDFM GTFS archive and a PRIM snapshot into ClickHouse."""
import argparse
import base64
import csv
import gzip
import hashlib
import io
import json
import re
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from zipfile import ZipFile

from app import PRIM, journeys, setting, unwrap


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class ClickHouse:
    def __init__(self):
        self.url = setting("CLICKHOUSE_URL")
        parsed = urlsplit(self.url)
        if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError("CLICKHOUSE_URL doit être une adresse HTTPS sans identifiants ni paramètres.")
        self.db = identifier(setting("CLICKHOUSE_DATABASE", "mobilite"))
        username, password = setting("CLICKHOUSE_USER"), setting("CLICKHOUSE_PASSWORD")
        if not username or not password:
            raise ValueError("Renseigner CLICKHOUSE_USER et CLICKHOUSE_PASSWORD dans le .env.")
        self.auth = "Basic " + base64.b64encode(f"{username}:{password}".encode()).decode()

    def query(self, sql, data=None, token=None):
        # Réponses compressées (gzip) : les instantanés PRIM et les horaires pèsent plusieurs Mo
        headers = {"Authorization": self.auth, "Accept-Encoding": "gzip"}
        url = self.url
        if data is not None:
            params = {"query": sql, "wait_end_of_query": "1", "enable_http_compression": "1"}
            if token:
                params["insert_deduplication_token"] = token
            url += "?" + urlencode(params)
            headers["Content-Encoding"] = "gzip"
        else:
            data = sql.encode()
            url += "?wait_end_of_query=1&enable_http_compression=1"
        request = Request(url, data=data, headers=headers)
        with build_opener(NoRedirect()).open(request, timeout=180) as response:
            body = response.read()
            if response.headers.get("Content-Encoding") == "gzip":
                body = gzip.decompress(body)
            return body.decode()


def identifier(name):
    if not re.fullmatch(r"[a-zA-Z_][a-zA-Z_0-9]*", name):
        raise ValueError(f"Identifiant SQL invalide : {name}")
    return name


def setup(ch):
    ch.query(f"CREATE DATABASE IF NOT EXISTS {ch.db}")
    ch.query(f"""
        CREATE TABLE IF NOT EXISTS {ch.db}.gtfs_archives
        (feed_version String, part UInt32, contents_base64 String)
        ENGINE = ReplacingMergeTree ORDER BY (feed_version, part)
    """)
    ch.query(f"""
        CREATE TABLE IF NOT EXISTS {ch.db}.gtfs_imports
        (feed_version String, member String, rows UInt64, imported_at DateTime64(3, 'UTC') DEFAULT now64())
        ENGINE = ReplacingMergeTree(imported_at) ORDER BY (feed_version, member)
    """)
    ch.query(f"""
        CREATE TABLE IF NOT EXISTS {ch.db}.prim_calls
        (snapshot_id String, journey_index UInt32, stop_sequence UInt32,
         line_ref String, journey_ref String, mode LowCardinality(String),
         stop_ref String, expected_arrival String, expected_departure String,
         aimed_arrival String, aimed_departure String, cancelled Bool)
        ENGINE = ReplacingMergeTree ORDER BY (snapshot_id, journey_index, stop_sequence)
    """)
    ch.query(f"""
        CREATE TABLE IF NOT EXISTS {ch.db}.realtime_snapshots
        (source LowCardinality(String), observed_at DateTime64(3, 'UTC') DEFAULT now64(),
         snapshot_id String, payload String)
        ENGINE = ReplacingMergeTree ORDER BY (source, snapshot_id)
    """)


def archive_digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def import_archive(ch, path, digest):
    table = f"{ch.db}.gtfs_archives"
    sql = f"INSERT INTO {table} FORMAT JSONEachRow"
    count = 0
    with path.open("rb") as stream:
        while chunk := stream.read(8 * 1024 * 1024):
            row = {"feed_version": digest, "part": count, "contents_base64": base64.b64encode(chunk).decode()}
            ch.query(sql, gzip.compress(json.dumps(row).encode() + b"\n", compresslevel=1),
                     f"{digest}:archive:{count}")
            count += 1
    found = int(ch.query(f"SELECT count() FROM {table} FINAL WHERE feed_version='{digest}'"))
    if found != count:
        raise ValueError(f"Archive incomplète : {found} blocs sur {count}")
    print(f"ZIP original : {count} blocs vérifiés", flush=True)


def import_member(ch, archive, member, digest):
    table = f"{ch.db}.gtfs_{identifier(Path(member).stem)}"
    mark = f"{ch.db}.gtfs_imports"
    previous = ch.query(f"SELECT rows FROM {mark} FINAL WHERE feed_version='{digest}' AND member='{member}'").strip()
    if previous:
        found = int(ch.query(f"SELECT count() FROM {table} FINAL WHERE _feed_version='{digest}'"))
        if found == int(previous):
            print(f"{member} : {found:,} lignes déjà vérifiées", flush=True)
            return
    with archive.open(member) as binary:
        reader = csv.reader(io.TextIOWrapper(binary, encoding="utf-8-sig"))
        names = [identifier(col) for col in next(reader)]
        if len(set(names)) != len(names) or {"_feed_version", "_row_number"}.intersection(names):
            raise ValueError(f"Colonnes GTFS incompatibles : {member}")
        columns = ", ".join(f"`{name}` String" for name in names)
        ch.query(f"CREATE TABLE IF NOT EXISTS {table} (_feed_version String, _row_number UInt64, {columns}) "
                 "ENGINE = ReplacingMergeTree ORDER BY (_feed_version, _row_number)")
        current = set(ch.query(f"SELECT name FROM system.columns WHERE database='{ch.db}' AND table='{table.split('.')[1]}'").splitlines())
        for name in names:
            if name not in current:
                ch.query(f"ALTER TABLE {table} ADD COLUMN IF NOT EXISTS `{name}` String")
        insert = f"INSERT INTO {table} (_feed_version,_row_number," + ",".join(f"`{n}`" for n in names) + ") FORMAT CSV"
        buffer = io.StringIO(newline="")
        writer = csv.writer(buffer, lineterminator="\n", quoting=csv.QUOTE_ALL)
        count = 0
        for row in reader:
            if not row:
                continue
            if len(row) != len(names):
                raise ValueError(f"{member} : nombre de colonnes invalide à la ligne {reader.line_num}")
            count += 1
            writer.writerow([digest, count, *row])
            if count % 100_000 == 0:
                ch.query(insert, gzip.compress(buffer.getvalue().encode(), compresslevel=1), f"{digest}:{member}:{count}")
                buffer.seek(0)
                buffer.truncate()
        if buffer.tell():
            ch.query(insert, gzip.compress(buffer.getvalue().encode(), compresslevel=1), f"{digest}:{member}:{count}")
    found = int(ch.query(f"SELECT count() FROM {table} FINAL WHERE _feed_version='{digest}'"))
    if found != count:
        raise ValueError(f"{member} : {found} lignes importées sur {count}")
    ch.query(f"INSERT INTO {mark} (feed_version, member, rows) VALUES ('{digest}', '{member}', {count})")
    print(f"{member} : {count:,} lignes vérifiées", flush=True)


def capture_prim(ch):
    key = setting("PRIM_KEY")
    if not key:
        raise ValueError("PRIM_KEY manquante.")
    request = Request(PRIM + "estimated-timetable?LineRef=ALL",
                      headers={"apikey": key, "Accept-Encoding": "gzip"})
    with build_opener(NoRedirect()).open(request, timeout=45) as response:
        stream = gzip.GzipFile(fileobj=response) if response.headers.get("Content-Encoding") == "gzip" else response
        raw = stream.read(100_000_001)
    if len(raw) > 100_000_000:
        raise ValueError("Réponse PRIM supérieure à 100 Mo.")
    live = journeys(json.loads(raw))
    if not live:
        raise ValueError("Aucune course dans l’instantané global PRIM.")
    digest = hashlib.sha256(raw).hexdigest()
    calls = []
    for journey_index, journey in enumerate(live):
        mode = journey.get("VehicleMode")
        if isinstance(mode, list):
            mode = ",".join(unwrap(value) for value in mode)
        ref = unwrap(journey.get("DatedVehicleJourneyRef")) or unwrap(journey.get("FramedVehicleJourneyRef", {}).get("DatedVehicleJourneyRef"))
        scheduled = journey.get("EstimatedCalls", {}).get("EstimatedCall", [])
        for stop_sequence, call in enumerate(scheduled):
            calls.append(json.dumps({
                "snapshot_id": digest, "journey_index": journey_index, "stop_sequence": stop_sequence,
                "line_ref": unwrap(journey.get("LineRef")), "journey_ref": ref,
                "mode": unwrap(mode), "stop_ref": unwrap(call.get("StopPointRef")),
                "expected_arrival": unwrap(call.get("ExpectedArrivalTime")),
                "expected_departure": unwrap(call.get("ExpectedDepartureTime")),
                "aimed_arrival": unwrap(call.get("AimedArrivalTime")),
                "aimed_departure": unwrap(call.get("AimedDepartureTime")),
                "cancelled": unwrap(journey.get("Cancellation")) in (True, "true")
            }, ensure_ascii=False))
    insert = f"INSERT INTO {ch.db}.prim_calls FORMAT JSONEachRow"
    for start in range(0, len(calls), 100_000):
        data = "\n".join(calls[start:start + 100_000]).encode()
        ch.query(insert, gzip.compress(data, compresslevel=1), f"{digest}:calls:{start}")
    found_calls = int(ch.query(f"SELECT count() FROM {ch.db}.prim_calls FINAL WHERE snapshot_id='{digest}'"))
    if found_calls != len(calls):
        raise ValueError(f"Prévisions PRIM incomplètes : {found_calls} passages sur {len(calls)}")
    row = {"source": "prim_estimated_timetable", "snapshot_id": digest, "payload": raw.decode()}
    ch.query(f"INSERT INTO {ch.db}.realtime_snapshots (source,snapshot_id,payload) FORMAT JSONEachRow",
             gzip.compress(json.dumps(row, ensure_ascii=False).encode() + b"\n", compresslevel=1), digest)
    found = int(ch.query(f"SELECT count() FROM {ch.db}.realtime_snapshots FINAL WHERE snapshot_id='{digest}'"))
    if found != 1:
        raise ValueError("L’instantané PRIM n’a pas été retrouvé après insertion.")
    print(f"Instantané PRIM : {len(live):,} courses, {found_calls:,} passages vérifiés", flush=True)


def paris_departures(ch):
    """Upcoming PRIM departures with GTFS stop coordinates in the Paris viewport."""
    sql = f"""
        WITH (SELECT snapshot_id FROM {ch.db}.realtime_snapshots FINAL
              WHERE source = 'prim_estimated_timetable' ORDER BY observed_at DESC LIMIT 1) AS latest,
             (SELECT feed_version FROM {ch.db}.gtfs_imports FINAL WHERE member IN ('stops.txt', 'routes.txt')
              GROUP BY feed_version HAVING uniqExact(member) = 2
              ORDER BY max(imported_at) DESC LIMIT 1) AS version
        SELECT s.stop_id AS id, s.stop_name AS name, lon, lat,
               if(p.mode = '', transform(r.route_type, ['0','1','2','3'], ['tram','metro','rail','bus'], 'other'), p.mode) AS mode,
               if(r.route_short_name = '', p.line_ref, r.route_short_name) AS line,
               extract(p.line_ref, '(C[0-9]+)') AS line_id,
               toUnixTimestamp(parseDateTimeBestEffortOrNull(coalesce(nullIf(p.expected_departure, ''), p.expected_arrival))) AS departure
        FROM {ch.db}.prim_calls AS p FINAL
        INNER JOIN (
            SELECT stop_id, stop_name, toFloat64OrNull(stop_lon) AS lon, toFloat64OrNull(stop_lat) AS lat
            FROM {ch.db}.gtfs_stops FINAL
            WHERE _feed_version = version AND lon BETWEEN 2.22 AND 2.48 AND lat BETWEEN 48.80 AND 48.92
        ) AS s ON s.stop_id = concat(if(startsWith(p.stop_ref, 'STIF:StopArea:SP:'), 'IDFM:monomodalStopPlace:', 'IDFM:'),
            extract(p.stop_ref, '(?:StopPoint:Q:|StopArea:SP:)([0-9]+)'))
        LEFT JOIN (
            SELECT route_id, route_type, route_short_name FROM {ch.db}.gtfs_routes FINAL WHERE _feed_version = version
        ) AS r ON r.route_id = concat('IDFM:', extract(p.line_ref, '(C[0-9]+)'))
        WHERE p.snapshot_id = latest AND NOT p.cancelled
          AND departure BETWEEN toUnixTimestamp(now()) AND toUnixTimestamp(now()) + 3600
        ORDER BY departure
        LIMIT 5 BY id, mode
        FORMAT JSONEachRow
    """
    rows = [json.loads(row) for row in ch.query(sql).splitlines()]
    status = json.loads(ch.query(f"""
        SELECT toUnixTimestamp(maxOrNull(observed_at)) AS updated
        FROM {ch.db}.realtime_snapshots WHERE source = 'prim_estimated_timetable'
        FORMAT JSONEachRow
    """))
    return {"departures": rows, "updatedAt": status["updated"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Tester la connexion, sans écriture.")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--prim", action="store_true", help="Enregistrer un instantané du flux global PRIM.")
    mode.add_argument("--watch-prim", type=int, metavar="SECONDS", help="Collecter le flux global PRIM à intervalle régulier.")

    args = parser.parse_args()
    if args.watch_prim is not None and args.watch_prim <= 0:
        parser.error("--watch-prim exige une cadence positive.")
    ch = ClickHouse()
    print("ClickHouse SELECT 1 :", ch.query("SELECT 1").strip(), flush=True)
    if args.check:
        return
    if args.prim or args.watch_prim:
        setup(ch)
        if args.prim:
            capture_prim(ch)
            return
        while True:
            try:
                capture_prim(ch)
            except HTTPError as error:
                if error.code not in {429, 500, 502, 503, 504}:
                    raise
                print(f"Collecte différée : HTTP {error.code}", flush=True)
                retry = error.headers.get("Retry-After", "")
                time.sleep(max(args.watch_prim, int(retry)) if retry.isdigit() else args.watch_prim)
                continue
            except (OSError, ValueError) as error:
                print(f"Collecte différée : {type(error).__name__}", flush=True)
            time.sleep(args.watch_prim)
    path = Path(setting("GTFS_ZIP", str(Path.home() / "Downloads/IDFM-gtfs.zip"))).expanduser()
    digest = archive_digest(path)
    setup(ch)
    with ZipFile(path) as archive:
        members = [member for member in archive.namelist() if re.fullmatch(r"[a-zA-Z_][a-zA-Z_0-9]*\.txt", member)]
        if not members:
            raise ValueError("Aucun fichier GTFS reconnu dans le ZIP.")
        import_archive(ch, path, digest)
        for member in sorted(members, key=lambda member: archive.getinfo(member).file_size):
            import_member(ch, archive, member, digest)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        raise SystemExit("Collecte arrêtée.") from None
    except HTTPError as error:
        raise SystemExit(f"Échec HTTP {error.code} ({error.reason}). Vérifier l’accès et les droits SQL.") from None
    except (OSError, URLError, ValueError) as error:
        raise SystemExit(f"Import interrompu : {error}") from None
