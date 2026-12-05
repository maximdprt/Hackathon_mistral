"""Fonction Vercel : GET /api/paris/network (tracés du réseau, couleur par ligne)."""
import gzip
import os
from http.server import BaseHTTPRequestHandler

FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "web", "paris-network.json.gz")


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        raw = open(FILE, "rb").read()
        gz = "gzip" in self.headers.get("Accept-Encoding", "")
        body = raw if gz else gzip.decompress(raw)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        if gz:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "public, max-age=3600")
        self.end_headers()
        self.wfile.write(body)
