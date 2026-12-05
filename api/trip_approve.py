"""Fonction Vercel : POST /api/trip/approve (validation humaine)"""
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

    def do_POST(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if size > 20000:
                raise ValueError
            data = json.loads(self.rfile.read(size) or b"{}")
        except ValueError:
            self._send({"error": "Requête invalide"}, 400)
            return
        self._send(_trip.handle_approve(str(data.get("token", "")), data.get("option"), data.get("approved") is True))

