"""Fonction Vercel : GET /api/trip/stations?hour=H"""
import json
import os
import sys
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _trip  # noqa: E402


class handler(BaseHTTPRequestHandler):
    def _send(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        q = parse_qs(urlparse(self.path).query)
        try:
            hour = float(q.get("hour", ["18"])[0])
        except ValueError:
            hour = 18.0
        self._send({**_trip.STATIONS_GEOJSON, "crowd": {sid: _trip.crowd(sid, hour) for sid in _trip.STATIONS},
                    "segments": [{"from": a, "to": b, "line": ln, "color": _trip.LINE_COLORS[ln],
                                  "occupancy": _trip.forecast(a, b, ln, n, hour)["occupancy"]} for a, b, ln, n in _trip.SEGMENTS],
                    "model": _trip.FORECAST_MODEL})
