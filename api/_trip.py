"""Trajet intelligent : « forecast, then prescribe ».

- Graphe : 12 stations parisiennes, segments M1/M3/M4/M5/M7/M14/RER A.
- Prévision par segment (temps de parcours, occupation, places) en quantiles q10/q50/q90 :
  profil horaire (pics 8h30 et 18h) — baseline saisonnière étiquetée comme telle, en attendant Timestral.
- Dijkstra dépendant du profil sur des états (station, ligne), pénalité de correspondance 4 min.
- Mistral Large 4 extrait les paramètres (function calling) ; l'algorithme décide du trajet.
- Aucun trajet ne démarre sans jeton d'approbation humaine (approve → ride).
"""
import base64
import hashlib
import hmac
import heapq
import json
import os
import math
import re
import secrets
import time
import unicodedata
from urllib.request import Request, urlopen

STATIONS = {
    "gare_est": ("Gare de l'Est", 2.3581, 48.8762), "republique": ("République", 2.3636, 48.8675),
    "chatelet": ("Châtelet", 2.3470, 48.8587), "opera": ("Opéra", 2.3315, 48.8707),
    "auber": ("Auber", 2.3292, 48.8724), "saint_lazare": ("Saint-Lazare", 2.3253, 48.8754),
    "etoile": ("Charles de Gaulle–Étoile", 2.2950, 48.8738), "la_defense": ("La Défense", 2.2383, 48.8919),
    "bastille": ("Bastille", 2.3691, 48.8532), "gare_lyon": ("Gare de Lyon", 2.3732, 48.8448),
    "nation": ("Nation", 2.3958, 48.8484), "montparnasse": ("Montparnasse", 2.3235, 48.8429),
}
LINE_COLORS = {"M1": "#FFCD00", "M3": "#837902", "M4": "#CF009E", "M5": "#FF7E2E", "M7": "#FA9ABA",
               "M14": "#62259D", "RER A": "#E3051C"}
# (from, to, ligne, durée nominale en min) — chaque segment est parcouru dans les deux sens
SEGMENTS = [
    ("la_defense", "etoile", "M1", 9), ("etoile", "chatelet", "M1", 14), ("chatelet", "bastille", "M1", 5),
    ("bastille", "gare_lyon", "M1", 3), ("gare_lyon", "nation", "M1", 5),
    ("la_defense", "etoile", "RER A", 5), ("etoile", "auber", "RER A", 4), ("auber", "chatelet", "RER A", 3),
    ("chatelet", "gare_lyon", "RER A", 3), ("gare_lyon", "nation", "RER A", 4),
    ("saint_lazare", "opera", "M3", 3), ("opera", "republique", "M3", 9),
    ("gare_est", "chatelet", "M4", 8), ("chatelet", "montparnasse", "M4", 12),
    ("gare_est", "republique", "M5", 4), ("republique", "bastille", "M5", 6),
    ("gare_est", "opera", "M7", 9), ("opera", "chatelet", "M7", 5),
    ("saint_lazare", "chatelet", "M14", 5), ("chatelet", "gare_lyon", "M14", 3),
]
TRANSFER_MIN = 4
FORECAST_MODEL = "baseline saisonnière (Timestral non disponible sur ce poste)"
_cache = {}
# Jetons signés (HMAC) : la validation humaine fonctionne aussi en serverless (aucun état serveur).
# Secret : APPROVAL_SECRET, sinon dérivé de la clé Mistral (secrète et identique sur chaque instance).
# Sans aucun des deux, secret aléatoire propre au processus : jamais de valeur fixe devinable.
_SECRET = (os.environ.get("APPROVAL_SECRET")
           or (hashlib.sha256(("approval:" + os.environ["MISTRAL_API_KEY"]).encode()).hexdigest() if os.environ.get("MISTRAL_API_KEY") else "")
           or secrets.token_hex(32)).encode()


def _sign(payload):
    raw = base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode()).decode()
    return raw + "." + hmac.new(_SECRET, raw.encode(), hashlib.sha256).hexdigest()[:32]


def _verify(token):
    raw, _, sig = (token or "").partition(".")
    if not raw or not hmac.compare_digest(sig, hmac.new(_SECRET, raw.encode(), hashlib.sha256).hexdigest()[:32]):
        return None
    try:
        return json.loads(base64.urlsafe_b64decode(raw.encode()))
    except ValueError:
        return None


def _seg_id(a, b, line):
    return f"{line}:{min(a, b)}-{max(a, b)}"


def _peak(hour):
    """Intensité de pointe 0..1 (pics 8h30 et 18h)."""
    return max(math.exp(-((hour - 8.5) ** 2) / 1.2), math.exp(-((hour - 18.0) ** 2) / 1.5))


def forecast(a, b, line, nominal, hour):
    """Quantiles prévus pour un segment à une heure donnée (mis en cache)."""
    key = (_seg_id(a, b, line), round(hour * 4) / 4)
    if key in _cache:
        return _cache[key]
    rnd = (hash(key[0]) % 97) / 97  # variabilité propre au segment, stable
    p = _peak(hour)
    q50 = nominal * (1 + 0.35 * p + 0.05 * rnd)
    spread = nominal * (0.08 + 0.45 * p * (0.6 + rnd) + (0.25 if line == "RER A" else 0.0) * p)
    occupancy = min(0.98, 0.25 + 0.7 * p * (0.7 + 0.5 * rnd))
    seats = max(0, round((1 - occupancy) * (180 if line == "RER A" else 110)))
    out = {"q10": round(q50 - spread * 0.4, 1), "q50": round(q50, 1), "q90": round(q50 + spread, 1),
           "occupancy": round(occupancy, 2), "seats_q10": max(0, round(seats * 0.5)), "seats_q50": seats}
    _cache[key] = out
    return out


def _norm(text):
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", " ", text).strip()


ALIASES = {_norm(name): sid for sid, (name, _, _) in STATIONS.items()}
ALIASES.update({"etoile": "etoile", "charles de gaulle": "etoile", "defense": "la_defense", "gare est": "gare_est",
                "gare de l est": "gare_est", "lyon": "gare_lyon", "lazare": "saint_lazare", "montparnasse bienvenue": "montparnasse"})


def find_station(text):
    t = _norm(text or "")
    if t in ALIASES:
        return ALIASES[t]
    for alias, sid in sorted(ALIASES.items(), key=lambda x: -len(x[0])):
        if alias in t:
            return sid
    return None


def parse_regex(message):
    """Repli sans LLM : noms de stations dans l'ordre d'apparition + heure « 18h » / « 18h30 »."""
    t = _norm(message)
    hits = []
    for alias, sid in ALIASES.items():
        for m in re.finditer(r"\b" + re.escape(alias) + r"\b", t):
            hits.append((m.start(), -len(alias), sid))
    ordered = []
    for _, _, sid in sorted(hits):
        if sid not in ordered:
            ordered.append(sid)
    m = re.search(r"(\d{1,2})\s*h\s*(\d{2})?", message.lower())
    hour = int(m.group(1)) + (int(m.group(2)) / 60 if m and m.group(2) else 0) if m else time.localtime().tm_hour + time.localtime().tm_min / 60
    low = message.lower()
    pref = "fiable" if "fiab" in low or "sûr" in low or "sur " in low else "confort" if "confort" in low or "assis" in low or "place" in low else "rapide"
    return {"origin": ordered[0] if ordered else None, "destination": ordered[1] if len(ordered) > 1 else None,
            "hour": hour, "preference": pref}


PLAN_TOOL = {"type": "function", "function": {
    "name": "plan_trip", "description": "Planifie un trajet en transports à Paris. Extrait les paramètres de la demande.",
    "parameters": {"type": "object", "properties": {
        "origin": {"type": "string", "description": "Station de départ"},
        "destination": {"type": "string", "description": "Station d'arrivée"},
        "depart_time": {"type": "string", "description": "Heure de départ HH:MM"},
        "preference": {"type": "string", "enum": ["rapide", "fiable", "confort"]}},
        "required": ["origin", "destination", "depart_time", "preference"]}}}


def parse_llm(message, api_key, model="mistral-large-4-0"):
    """Mistral Large 4 en function calling : extraction des paramètres uniquement."""
    body = {"model": model, "tool_choice": "any", "tools": [PLAN_TOOL], "messages": [
        {"role": "system", "content": "Tu extrais les paramètres d'un trajet. Stations connues : "
                                      + ", ".join(n for n, _, _ in STATIONS.values()) + "."},
        {"role": "user", "content": message}]}
    req = Request("https://api.mistral.ai/v1/chat/completions", data=json.dumps(body).encode(),
                  headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"})
    with urlopen(req, timeout=12) as res:
        data = json.load(res)
    call = data["choices"][0]["message"]["tool_calls"][0]["function"]
    args = json.loads(call["arguments"]) if isinstance(call["arguments"], str) else call["arguments"]
    h, _, mnt = (args.get("depart_time") or "").partition(":")
    hour = int(h) + int(mnt or 0) / 60 if h.isdigit() else None
    return {"origin": find_station(args.get("origin")), "destination": find_station(args.get("destination")),
            "hour": hour, "preference": args.get("preference") or "rapide"}


def _cost(fc, pref):
    if pref == "fiable":
        return fc["q50"] + 1.0 * (fc["q90"] - fc["q50"])
    if pref == "confort":
        return fc["q50"] * (1 + 1.5 * fc["occupancy"])
    return fc["q50"]


def _search(origin, destination, hour, pref, banned=frozenset()):
    """Dijkstra sur (station, ligne) ; contrainte de disponibilité : q10 places < 1 → +15 min."""
    adj = {}
    for a, b, line, nominal in SEGMENTS:
        adj.setdefault(a, []).append((b, line, nominal))
        adj.setdefault(b, []).append((a, line, nominal))
    heap = [(0.0, 0, origin, None, [])]
    seen = set()
    n = 0
    while heap:
        cost, _, st, line, path = heapq.heappop(heap)
        if (st, line) in seen:
            continue
        seen.add((st, line))
        if st == destination:
            return cost, path
        for nxt, ln, nominal in adj.get(st, []):
            if _seg_id(st, nxt, ln) in banned:
                continue
            fc = forecast(st, nxt, ln, nominal, hour)
            c = _cost(fc, pref) + (TRANSFER_MIN if line and ln != line else 0) + (15 if fc["seats_q10"] < 1 else 0)
            n += 1
            heapq.heappush(heap, (cost + c, n, nxt, ln, path + [(st, nxt, ln, nominal, fc)]))
    return None, None


def _summary(path, hour, label):
    lines = []
    for *_, ln, _, _ in path:
        if not lines or lines[-1] != ln:
            lines.append(ln)
    transfers = len(lines) - 1
    eta50 = sum(s[4]["q50"] for s in path) + TRANSFER_MIN * transfers
    eta90 = sum(s[4]["q90"] for s in path) + TRANSFER_MIN * transfers
    occ = sum(s[4]["occupancy"] for s in path) / len(path)
    clock = lambda m: f"{int((hour * 60 + m) // 60) % 24:02d}h{int(hour * 60 + m) % 60:02d}"
    return {"label": label, "lines": lines, "transfers": transfers, "eta_q50_min": round(eta50, 1), "eta_q90_min": round(eta90, 1),
            "arrival_q50": clock(eta50), "arrival_q90": clock(eta90), "occupancy": round(occ, 2),
            "score": round(eta50 + 0.5 * (eta90 - eta50) + 5 * occ, 2),
            "segments": [{"from": STATIONS[a][0], "to": STATIONS[b][0], "from_id": a, "to_id": b, "line": ln,
                          "color": LINE_COLORS[ln], "minutes": fc["q50"], "q90": fc["q90"], "occupancy": fc["occupancy"],
                          "coords": [[STATIONS[a][1], STATIONS[a][2]], [STATIONS[b][1], STATIONS[b][2]]]} for a, b, ln, _, fc in path]}


def plan(origin, destination, hour, preference):
    """Top 3 sans doublon (profils rapide / fiable / confort, puis variantes), recommandation chiffrée."""
    options, keys = [], set()
    for pref, label in (("rapide", "Le plus rapide"), ("fiable", "Le plus fiable"), ("confort", "Le plus confortable")):
        _, path = _search(origin, destination, hour, pref)
        if path:
            key = tuple((a, b, ln) for a, b, ln, *_ in path)
            if key not in keys:
                keys.add(key)
                options.append(_summary(path, hour, label))
    # variantes si moins de 3 options distinctes : on interdit tour à tour un segment du meilleur chemin
    base = options[0]["segments"] if options else []
    for seg in base:
        if len(options) >= 3:
            break
        _, path = _search(origin, destination, hour, preference, frozenset({_seg_id(seg["from_id"], seg["to_id"], seg["line"])}))
        if path:
            key = tuple((a, b, ln) for a, b, ln, *_ in path)
            if key not in keys:
                keys.add(key)
                options.append(_summary(path, hour, "Alternative"))
    if not options:
        return {"options": [], "recommended": None, "justification": "Aucun trajet trouvé dans notre graphe."}
    best = min(range(len(options)), key=lambda i: options[i]["score"])
    o = options[best]
    others = [x for i, x in enumerate(options) if i != best]
    gain = f" ; {round(min(x['eta_q90_min'] for x in others) - o['eta_q90_min'], 1):+} min sur le pire cas face à l'option suivante" if others else ""
    just = (f"Recommandé : {' → '.join(o['lines'])}, arrivée prévue {o['arrival_q50']} (au pire {o['arrival_q90']}, q90), "
            f"{o['transfers']} correspondance(s), affluence {round(o['occupancy'] * 100)} %. "
            f"Score = ETA q50 + 0,5 × (q90 − q50) + 5 × affluence = {o['score']}{gain}.")
    return {"options": options, "recommended": best, "justification": just}


def handle_plan(message, mistral_key):
    t0 = time.time()
    spans = []
    params, parser = None, "regex"
    if mistral_key:
        try:
            params = parse_llm(message, mistral_key)
            parser = "mistral-large-4-0 (function calling)"
        except Exception as error:
            spans.append({"name": "parse_request", "error": type(error).__name__})
    if not params or not params.get("origin") or not params.get("destination"):
        fallback = parse_regex(message)
        params = {k: (params or {}).get(k) or fallback[k] for k in fallback}
    if params.get("hour") is None:
        params["hour"] = time.localtime().tm_hour + time.localtime().tm_min / 60
    spans.append({"name": "parse_request", "parser": parser, "ms": round((time.time() - t0) * 1000)})
    if not params["origin"] or not params["destination"] or params["origin"] == params["destination"]:
        return {"error": "Je n'ai pas reconnu le départ et l'arrivée. Stations disponibles : "
                         + ", ".join(n for n, _, _ in STATIONS.values()) + ".", "params": params}
    t1 = time.time()
    result = plan(params["origin"], params["destination"], params["hour"], params["preference"])
    spans += [{"name": "timestral_forecast", "model": FORECAST_MODEL, "cached_segments": len(_cache)},
              {"name": "route_search", "ms": round((time.time() - t1) * 1000), "options": len(result["options"])},
              {"name": "agent_explanation", "text": result["justification"]}]
    token = _sign({"o": params["origin"], "d": params["destination"], "h": params["hour"], "p": params["preference"], "t": time.time()})
    return {"params": {**params, "origin_name": STATIONS[params["origin"]][0], "destination_name": STATIONS[params["destination"]][0]},
            **result, "approval_token": token, "forecast_model": FORECAST_MODEL, "parser": parser, "trace": spans}


def handle_approve(token, option, approved):
    """Validation humaine imposée dans le code : sans jeton approuvé, pas de ride_token."""
    claims = _verify(token)
    if not claims or time.time() - claims.get("t", 0) > 900:
        return {"error": "Jeton d'approbation invalide ou expiré."}
    if not approved:
        return {"status": "refused", "human_approval": 0}
    opts = plan(claims["o"], claims["d"], claims["h"], claims["p"])["options"]  # même calcul déterministe
    if not isinstance(option, int) or not 0 <= option < len(opts):
        return {"error": "Option invalide."}
    ride = _sign({"ride": option, "t": time.time()})
    return {"status": "approved", "human_approval": 1, "ride_token": ride, "route": {
        "dest": opts[option]["segments"][-1]["to"],
        "segments": [{k: s[k] for k in ("from", "to", "line", "minutes", "color", "coords")} for s in opts[option]["segments"]]}}


STATIONS_GEOJSON = {"type": "FeatureCollection", "features": [
    {"type": "Feature", "geometry": {"type": "Point", "coordinates": [lon, lat]},
     "properties": {"id": sid, "name": name, "lines": sorted({ln for a, b, ln, _ in SEGMENTS if sid in (a, b)})}}
    for sid, (name, lon, lat) in STATIONS.items()]}


def crowd(station_id, hour):
    """Affluence prévue moyenne des segments touchant la station."""
    vals = [forecast(a, b, ln, nom, hour)["occupancy"] for a, b, ln, nom in SEGMENTS if station_id in (a, b)]
    return round(sum(vals) / len(vals), 2) if vals else None
