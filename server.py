"""ResumeBoard HTTP API and static client. Python standard library only."""
import hashlib
import json
import os
import re
import secrets
import sqlite3
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
STATIC = {
    "/": ("index.html", "text/html"),
    "/app.js": ("app.js", "text/javascript"),
    "/style.css": ("style.css", "text/css"),
    "/sw.js": ("sw.js", "text/javascript"),
}
METRICS = ("map50", "map5095", "precision", "recall")
SAMPLE = [
    {"model": "YOLOv11n", "map50": .321, "map5095": .179, "precision": .402, "recall": .308},
    {"model": "PCSR only", "map50": .347, "map5095": .196, "precision": .429, "recall": .326},
    {"model": "PCSR + VSDL", "map50": .369, "map5095": .213, "precision": .456, "recall": .352},
]
DEFAULTS = dict(title="UAV detection benchmark", metric="map50", dataset=SAMPLE,
                baseline="YOLOv11n", selected="PCSR + VSDL", notes="", stage="Data",
                inspector=True, position=0)


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def encode(value):
    return json.dumps(value, ensure_ascii=True, allow_nan=False, separators=(",", ":"))


def string(value, max_size):
    return isinstance(value, str) and len(value) <= max_size and not any(
        0xD800 <= ord(char) <= 0xDFFF for char in value)


def valid_dataset(rows):
    if not isinstance(rows, list) or not 1 <= len(rows) <= 100:
        return False
    names = set()
    for row in rows:
        if not isinstance(row, dict) or set(row) != {"model", *METRICS}:
            return False
        name = row["model"]
        if not string(name, 80) or not name.strip() or name in names:
            return False
        if any(type(row[k]) not in (int, float) or not 0 <= row[k] <= 1 for k in METRICS):
            return False
        names.add(name)
    return True


VALIDATORS = {
    "title": lambda v: string(v, 120),
    "notes": lambda v: string(v, 4000),
    "metric": lambda v: v in METRICS,
    "dataset": valid_dataset,
    "baseline": lambda v: string(v, 80),
    "selected": lambda v: string(v, 80),
    "stage": lambda v: v in ("Data", "Compose", "Review"),
    "inspector": lambda v: type(v) is bool,
    "position": lambda v: type(v) is int and 0 <= v <= 1000,
}


class APIError(Exception):
    def __init__(self, status, message):
        self.status = status
        self.message = message


@contextmanager
def database(path):
    connection = sqlite3.connect(path, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def init(path):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with database(path) as db:
        db.execute("PRAGMA journal_mode = WAL")
        db.executescript("""
            CREATE TABLE IF NOT EXISTS boards (
                id TEXT PRIMARY KEY, edit_hash TEXT NOT NULL, view_hash TEXT NOT NULL,
                state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS receipts (
                board TEXT NOT NULL REFERENCES boards(id), operation TEXT NOT NULL,
                fingerprint TEXT NOT NULL, applied INTEGER NOT NULL, PRIMARY KEY(board, operation)
            );
            CREATE TABLE IF NOT EXISTS creations (
                request TEXT PRIMARY KEY, board TEXT NOT NULL REFERENCES boards(id)
            );
        """)


def snapshot(row, role):
    return {"state": json.loads(row["state"]), "revision": row["revision"], "role": role}


class Handler(BaseHTTPRequestHandler):
    def log_request(self, code="-", size="-"):
        if str(code).startswith("5"):
            super().log_request(code, size)

    def send_bytes(self, code, body, mime):
        self.send_response(code)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, code, data):
        self.send_bytes(code, encode(data).encode(), "application/json")

    def payload(self):
        if self.headers.get_content_type() != "application/json":
            raise APIError(415, "Expected JSON.")
        try:
            length = int(self.headers.get("Content-Length", "-1"))
        except ValueError:
            raise APIError(400, "Invalid length.")
        if not 0 < length <= 256_000:
            raise APIError(413, "Invalid or oversized request.")
        try:
            data = json.loads(self.rfile.read(length))
        except (ValueError, RecursionError):
            raise APIError(400, "Malformed JSON.")
        if not isinstance(data, dict):
            raise APIError(400, "Expected a JSON object.")
        return data

    def create(self, db):
        # Client-generated edit key also makes creation retryable after a lost response.
        data = self.payload()
        edit, view = data.get("edit"), data.get("view")
        if any(not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{64}", key)
               for key in (edit, view)) or secrets.compare_digest(edit, view):
            raise APIError(400, "Expected two distinct 256-bit keys.")
        fingerprint = digest(edit + view)
        db.execute("BEGIN IMMEDIATE")
        previous = db.execute("SELECT board FROM creations WHERE request=?", (fingerprint,)).fetchone()
        if previous:
            return 200, {"id": previous["board"]}
        board = secrets.token_hex(12)
        state = {key: {"value": value, "version": 0} for key, value in DEFAULTS.items()}
        db.execute("INSERT INTO boards (id,edit_hash,view_hash,state) VALUES (?,?,?,?)",
                   (board, digest(edit), digest(view), encode(state)))
        db.execute("INSERT INTO creations VALUES (?,?)", (fingerprint, board))
        return 201, {"id": board}

    def edit(self, db, row, role):
        data = self.payload()
        field, operation, base = data.get("field"), data.get("id"), data.get("base")
        value = data.get("value")
        if (not isinstance(field, str) or field not in VALIDATORS
                or not isinstance(operation, str) or not re.fullmatch(r"[a-f0-9]{32}", operation)
                or type(base) is not int or not 0 <= base <= 2**53 - 1
                or not VALIDATORS[field](value)):
            raise APIError(400, "Invalid field, version, operation ID, or value.")
        fingerprint = digest(encode([field, base, value]))
        receipt = db.execute("SELECT fingerprint, applied FROM receipts WHERE board=? AND operation=?",
                             (row["id"], operation)).fetchone()
        result = snapshot(row, role)
        if receipt:
            if receipt["fingerprint"] != fingerprint:
                raise APIError(409, "This operation ID was used for a different edit.")
            result["applied"] = receipt["applied"]
            return 200, result
        current = result["state"][field]
        if base != current["version"] and current["value"] != value:
            return 409, result
        if current["value"] != value:
            result["revision"] += 1
            result["state"][field] = {"version": result["revision"], "value": value}
            db.execute("UPDATE boards SET state=?, revision=? WHERE id=?",
                       (encode(result["state"]), result["revision"], row["id"]))
        result["applied"] = result["state"][field]["version"]
        db.execute("INSERT INTO receipts VALUES (?,?,?,?)",
                   (row["id"], operation, fingerprint, result["applied"]))
        return 200, result

    def route(self):
        path = urlsplit(self.path).path
        if self.command == "GET" and path in STATIC:
            name, mime = STATIC[path]
            self.send_bytes(200, (ROOT / "public" / name).read_bytes(), mime)
            return
        if self.command == "GET" and path == "/api/health":
            self.send_json(200, {"ok": True})
            return
        with database(self.server.db_path) as db:
            if self.command == "POST" and path == "/api/boards":
                code, result = self.create(db)
            else:
                match = re.fullmatch(r"/api/boards/([a-f0-9]{24})", path)
                if not match:
                    raise APIError(404, "Page or API route not found.")
                if self.command == "POST":
                    db.execute("BEGIN IMMEDIATE")
                row = db.execute("SELECT * FROM boards WHERE id=?", (match[1],)).fetchone()
                auth = self.headers.get("Authorization", "")
                if not row or not re.fullmatch(r"Bearer [a-f0-9]{64}", auth):
                    raise APIError(403, "A valid workspace link is required.")
                key = digest(auth[7:])
                if secrets.compare_digest(key, row["edit_hash"]):
                    role = "editor"
                elif secrets.compare_digest(key, row["view_hash"]):
                    role = "viewer"
                else:
                    raise APIError(403, "A valid workspace link is required.")
                if self.command == "GET":
                    code, result = 200, snapshot(row, role)
                elif role == "editor":
                    code, result = self.edit(db, row, role)
                else:
                    raise APIError(403, "This workspace link is read-only.")
        self.send_json(code, result)

    def dispatch(self):
        try:
            self.route()
        except APIError as exc:
            self.send_json(exc.status, {"error": exc.message})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except sqlite3.OperationalError:
            self.send_json(503, {"error": "Storage temporarily unavailable. Retry shortly."})

    do_GET = dispatch
    do_POST = dispatch


def make_server(host, port, path):
    init(path)
    server = ThreadingHTTPServer((host, port), Handler)
    server.db_path = path
    return server


if __name__ == "__main__":
    bind = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", "8000"))
    db_path = os.environ.get("RESUMEBOARD_DB", str(ROOT / "data" / "resumeboard.sqlite3"))
    with make_server(bind, port, db_path) as http:
        print(f"ResumeBoard listening on port {port}", flush=True)
        http.serve_forever()
