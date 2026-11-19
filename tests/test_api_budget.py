import datetime as dt
import io
import json
import http.client
import threading
from unittest.mock import patch
from http.server import ThreadingHTTPServer
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from pathlib import Path
from urllib.error import HTTPError

from companion.paper_margins import Handler, HOST, Budget, Problem, RESERVE, USD, ask

class BudgetTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "budget.db"
        self.budget = Budget(self.path)
        self.end = dt.date.today() + dt.timedelta(days=10)

    def start(self, amount="50"):
        self.budget.activate(self.end, Decimal(amount))

    def test_maximum_and_expiration(self):
        for amount in ("100.01", "0", "-1", "NaN"):
            with self.assertRaises(ValueError):
                self.start(amount)
        with self.assertRaises(ValueError):
            self.budget.activate(dt.date.today(), Decimal("100"))
        self.start()
        with self.assertRaises(ValueError):
            self.start()
        import sqlite3
        with sqlite3.connect(self.path) as db:
            db.execute("UPDATE grant_budget SET expires=?", (dt.date.today().isoformat(),))
        with self.assertRaises(Problem):
            self.budget.reserve()
        self.start("100")
        self.assertEqual(self.budget.current()[1], 100 * USD)

    def test_concurrent_restart_and_unknown_outcome(self):
        self.start("0.40")
        def reserve(_):
            try:
                return Budget(self.path).reserve()
            except Problem:
                return None
        with ThreadPoolExecutor(4) as pool:
            self.assertEqual(sum(bool(x) for x in pool.map(reserve, range(4))), 1)
        with self.assertRaises(Problem):
            Budget(self.path).reserve()
        self.assertEqual(self.budget.current()[1], 400_000_000 - RESERVE)

    def test_model_charge_and_image(self):
        self.start()
        def ok(payload, _):
            self.assertEqual(payload["input"][0]["content"][1]["type"], "input_image")
            self.assertFalse(payload["store"])
            return {"usage": {"input_tokens": 1000, "output_tokens": 500}, "output": [
                {"type": "message", "content": [{"type": "output_text", "text": "回答"}]}]}
        self.assertEqual(ask({"prompt": "質問", "image": "data:image/png;base64,AAAA"}, self.budget, "", ok)["answer"], "回答")
        self.assertEqual(self.budget.current()[1], 50 * USD - 3_000_000)

    def test_quota_and_rate_limits(self):
        self.start()
        def fail(code):
            def upstream(*_):
                raise HTTPError("", 429, "", {}, io.BytesIO(json.dumps({"error":{"code":code}}).encode()))
            return upstream
        for code, status in [("rate_limit_exceeded", 502), ("credit_balance_exhausted", 402)]:
            with self.assertRaises(Problem) as error:
                ask({"prompt":"?"}, self.budget, "", fail(code))
            self.assertEqual(error.exception.status, status)
        with self.assertRaises(Problem):
            ask({"prompt":"?"}, Budget(self.path), "", lambda *_: self.fail("送信されました"))

    def test_loopback_handler(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.origin = "chrome-extension://" + "a" * 32
        server.key = "unused"
        server.budget = self.budget
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        def post(origin):
            from contextlib import closing
            with closing(http.client.HTTPConnection(*server.server_address)) as connection:
                connection.request("POST", "/ask", '{"prompt":"?"}', headers={
                    "Host": HOST, "Origin": origin, "Content-Type": "application/json"})
                response = connection.getresponse()
                return response.status, json.load(response)
        with patch("companion.paper_margins.ask", return_value={"answer":"回答"}) as model:
            self.assertEqual(post("https://example.com")[0], 403)
            model.assert_not_called()
            self.assertEqual(post(server.origin), (200, {"answer":"回答"}))
            model.assert_called_once()

    def test_timeout_keeps_reservation(self):
        self.start()
        def timeout(*_):
            raise TimeoutError()
        with self.assertRaises(Problem):
            ask({"prompt":"?"}, self.budget, "", timeout)
        self.assertEqual(Budget(self.path).current()[1], 50 * USD - RESERVE)
