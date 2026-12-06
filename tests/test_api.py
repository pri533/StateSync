import json
import secrets
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from server import make_server


class SyncAPI(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "test.sqlite3"
        self.start()
        self.edit = secrets.token_hex(32)
        self.view = secrets.token_hex(32)
        self.create_payload = {"edit": self.edit, "view": self.view}
        status, data = self.call("/api/boards", self.create_payload)
        self.assertEqual(status, 201)
        self.board = "/api/boards/" + data["id"]

    def start(self):
        self.server = make_server("127.0.0.1", 0, self.path)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.thread = threading.Thread(target=self.server.serve_forever)
        self.thread.start()

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def tearDown(self):
        self.stop()
        self.temp.cleanup()

    def call(self, path, data=None, key=None):
        headers = {"Content-Type": "application/json"}
        if key:
            headers["Authorization"] = "Bearer " + key
        request = Request(self.url + path, None if data is None else json.dumps(data).encode(), headers)
        try:
            response = urlopen(request, timeout=5)
        except HTTPError as error:
            response = error
        with response:
            return response.status, json.load(response)

    def patch(self, field, value, base=0, operation=None, key=None):
        return self.call(self.board, {"field": field, "value": value, "base": base,
                                     "id": operation or secrets.token_hex(16)}, key or self.edit)

    def test_access_is_scoped(self):
        self.assertEqual(self.call(self.board)[0], 403)
        self.assertEqual(self.call(self.board, key=secrets.token_hex(32))[0], 403)
        self.assertEqual(self.call(self.board, key=self.view)[1]["role"], "viewer")
        self.assertEqual(self.patch("title", "Forbidden", key=self.view)[0], 403)
        self.assertEqual(self.call(self.board, key=self.edit)[1]["revision"], 0)

    def test_cross_device_disjoint_edits_merge_and_persist_after_restart(self):
        with ThreadPoolExecutor(2) as pool:
            title = pool.submit(self.patch, "title", "A new draft")
            metric = pool.submit(self.patch, "metric", "precision")
            self.assertEqual([title.result()[0], metric.result()[0]], [200, 200])
        self.stop()
        self.start()
        state = self.call(self.board, key=self.view)[1]
        self.assertEqual(state["revision"], 2)
        self.assertEqual(state["state"]["title"]["value"], "A new draft")
        self.assertEqual(state["state"]["metric"]["value"], "precision")

    def test_competing_writes_require_resolution(self):
        with ThreadPoolExecutor(2) as pool:
            a = pool.submit(self.patch, "title", "Device A")
            b = pool.submit(self.patch, "title", "Device B")
            results = [a.result(), b.result()]
        self.assertEqual(sorted(status for status, _ in results), [200, 409])
        conflict = next(data for status, data in results if status == 409)
        version = conflict["state"]["title"]["version"]
        self.assertEqual(self.patch("title", "Chosen value", version)[0], 200)

    def test_retry_acknowledges_original_version_after_later_edits(self):
        operation = secrets.token_hex(16)
        first = self.patch("title", "First", operation=operation)[1]
        self.patch("title", "Second", first["applied"])
        status, latest = self.patch("title", "First", operation=operation)
        self.assertEqual(status, 200)
        self.assertEqual(latest["applied"], first["applied"])
        self.assertEqual(latest["state"]["title"]["value"], "Second")
        self.assertEqual(self.patch("title", "Tampered", operation=operation)[0], 409)

    def test_retried_creation_returns_original_board(self):
        status, result = self.call("/api/boards", self.create_payload)
        self.assertEqual(status, 200)
        self.assertEqual("/api/boards/" + result["id"], self.board)

    def test_rejects_malformed_and_invalid_fields(self):
        for field, value, base in [
            ("unknown", "x", 0), (["title"], "x", 0), ("title", "x" * 121, 0),
            ("title", "\ud800", 0), ("metric", {}, 0), ("inspector", 1, 0),
            ("position", 1001, 0), ("stage", "Unknown", 0), ("dataset", [], 0),
            ("dataset", [{"model": "M", "map50": 1, "map5095": 0, "precision": True, "recall": 0}], 0),
            ("title", "x", True), ("title", "x", 2**60),
        ]:
            with self.subTest(field=field, value=value, base=base):
                self.assertEqual(self.patch(field, value, base=base)[0], 400)

    def test_same_value_is_safe_and_does_not_increment_revision(self):
        self.patch("title", "Shared title")
        status, data = self.patch("title", "Shared title")
        self.assertEqual(status, 200)
        self.assertEqual(data["revision"], 1)
