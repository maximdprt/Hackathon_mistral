"""Redirection : la logique de trajet est dans api/_trip.py (partagée avec les fonctions Vercel)."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "api"))
from _trip import *  # noqa: E402,F401,F403
from _trip import _cache, _sign, _verify  # noqa: E402,F401
