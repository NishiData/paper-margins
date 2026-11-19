"""Local OpenAI bridge for the Paper Margins reader (Python 3.9+, standard library)."""
import argparse
import datetime as dt
import getpass
import json
import os
import re
import sqlite3
import sys
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

PORT = 47831
HOST = f"127.0.0.1:{PORT}"
MODEL = "gpt-5.4-mini-2026-03-17"
OUTPUT_LIMIT = 4096
# Integer nano-USD per token, standard tier. Reserve a full context before dispatch.
INPUT_RATE, OUTPUT_RATE = 750, 4500
USD = 10**9
RESERVE = 400_000 * INPUT_RATE + OUTPUT_LIMIT * OUTPUT_RATE
MAX_BODY = 32 * 1024**2


class Problem(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class Budget:
    def __init__(self, path):
        self.path = path
        with sqlite3.connect(path) as db:
            db.execute("CREATE TABLE IF NOT EXISTS grant_budget (id INTEGER PRIMARY KEY CHECK(id=1), "
                       "expires TEXT NOT NULL, available INTEGER NOT NULL, blocked INTEGER NOT NULL)")

    def current(self):
        with sqlite3.connect(self.path) as db:
            return db.execute("SELECT expires, available, blocked FROM grant_budget WHERE id=1").fetchone()

    def activate(self, expires, amount):
        today = dt.date.today()
        if not today < expires <= today + dt.timedelta(days=32):
            raise ValueError("有効期限には、現在の月間付与分の期限を指定してください。")
        if not amount.is_finite() or not 0 < amount <= 100 or amount != amount.quantize(Decimal(".01")):
            raise ValueError("残高は0ドルより大きく100ドル以下で、セント単位で入力してください。")
        with sqlite3.connect(self.path) as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT 1 FROM grant_budget WHERE expires > ?", (today.isoformat(),)).fetchone():
                raise ValueError("利用期間中の枠は追加・リセットできません。")
            db.execute("INSERT OR REPLACE INTO grant_budget VALUES (1, ?, ?, 0)",
                       (expires.isoformat(), int(amount * USD)))

    def reserve(self):
        with sqlite3.connect(self.path) as db:
            result = db.execute("UPDATE grant_budget SET available=available-? WHERE id=1 AND blocked=0 "
                                "AND expires>? AND available>=?", (RESERVE, dt.date.today().isoformat(), RESERVE))
            if not result.rowcount:
                raise Problem(402, "APIの利用枠が不足、期限切れ、または停止中です。ChatGPT経由に切り替えられます。")
            return db.execute("SELECT expires FROM grant_budget WHERE id=1").fetchone()[0]

    def settle(self, period, cost, blocked=False):
        with sqlite3.connect(self.path) as db:
            db.execute("UPDATE grant_budget SET available=available+?, blocked=max(blocked,?) WHERE expires=?",
                       (RESERVE - cost, int(blocked), period))


def input_payload(data):
    if not isinstance(data, dict) or not isinstance(data.get("prompt"), str) or not data["prompt"].strip():
        raise Problem(400, "質問がありません。")
    content = [{"type": "input_text", "text": data["prompt"]}]
    if data.get("image"):
        if not re.fullmatch(r"data:image/png;base64,[A-Za-z0-9+/=]+", data["image"]):
            raise Problem(400, "選択画像を確認してください。")
        content.append({"type": "input_image", "image_url": data["image"]})
    if data.get("pdf"):
        if not re.fullmatch(r"data:application/pdf;base64,[A-Za-z0-9+/=]+", data["pdf"]):
            raise Problem(400, "PDFを確認してください。")
        content.append({"type": "input_file", "filename": "paper.pdf", "file_data": data["pdf"]})
    return {"model": MODEL, "service_tier": "default", "store": False, "max_output_tokens": OUTPUT_LIMIT,
            "input": [{"role": "user", "content": content}]}


def openai_response(payload, key):
    req = Request("https://api.openai.com/v1/responses", data=json.dumps(payload).encode(),
                  headers={"Content-Type": "application/json", "Authorization": "Bearer " + key})
    with urlopen(req, timeout=150) as response:
        return json.load(response)


def ask(data, budget, key, upstream=openai_response):
    payload = input_payload(data)
    period = budget.reserve()
    try:
        response = upstream(payload, key)
    except HTTPError as exc:
        try:
            code = json.load(exc).get("error", {}).get("code")
        except (ValueError, AttributeError):
            code = None
        if code in ("credit_balance_exhausted", "insufficient_quota", "billing_hard_limit_reached"):
            budget.settle(period, 0, blocked=True)
            raise Problem(402, "OpenAIが残高・利用枠の不足を返しました。この期間のAPI送信を停止しました。")
        if exc.code in (400, 401, 403, 404, 413, 429):
            budget.settle(period, 0)
        raise Problem(502, f"OpenAIがリクエストを受理できませんでした（HTTP {exc.code}）。")
    except (OSError, URLError, ValueError):
        raise Problem(502, "応答を確認できません。重複送信を避けるため自動再試行はしません。")
    usage = response.get("usage") or {}
    inputs, outputs = usage.get("input_tokens"), usage.get("output_tokens")
    if type(inputs) is int and type(outputs) is int and inputs >= 0 and outputs >= 0:
        cost = inputs * INPUT_RATE + outputs * OUTPUT_RATE
        budget.settle(period, cost, blocked=cost > RESERVE)
    answer = "\n".join(part.get("text") or part.get("refusal", "") for item in response.get("output", [])
                       for part in item.get("content", []) if part.get("type") in ("output_text", "refusal")).strip()
    if not answer:
        raise Problem(502, "保存できる回答本文がありませんでした。")
    if response.get("status") == "incomplete":
        answer += "\n\n（APIの応答は途中で終了しました。）"
    return {"answer": answer}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # Questions and credentials never go into request logs.

    def permitted(self):
        return (self.path == "/ask" and self.headers.get("Host") == HOST
                and self.headers.get("Origin") == self.server.origin)

    def reply(self, status, data):
        body = json.dumps(data).encode()
        self.send_response(status)
        if self.permitted():
            self.send_header("Access-Control-Allow-Origin", self.server.origin)
            self.send_header("Access-Control-Allow-Methods", "POST")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.reply(200 if self.permitted() else 403, {})

    def do_POST(self):
        if not self.permitted():
            return self.reply(403, {"error": "Paper Marginsの拡張機能IDを確認してください。"})
        try:
            if self.headers.get_content_type() != "application/json":
                raise Problem(415, "JSONが必要です。")
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= MAX_BODY:
                raise Problem(413, "添付が大きすぎます。範囲を小さくするか、PDFの添付を外してください。")
            data = json.loads(self.rfile.read(length))
            result = ask(data, self.server.budget, self.server.key)
        except Problem as exc:
            return self.reply(exc.status, {"error": str(exc)})
        except (ValueError, TypeError):
            return self.reply(400, {"error": "送信データを確認してください。"})
        except Exception:
            return self.reply(500, {"error": "ローカル接続でエラーが発生しました。"})
        self.reply(200, result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--extension-id", help="Paper Margins Chrome/Edge extension ID")
    args = parser.parse_args()
    extension_id = args.extension_id or input("Paper Marginsの拡張機能ID: ").strip()
    if not re.fullmatch("[a-p]{32}", extension_id):
        sys.exit("拡張機能IDを確認してください。")
    directory = Path.home() / ".paper-margins"
    directory.mkdir(mode=0o700, exist_ok=True)
    budget = Budget(directory / "api-budget.sqlite3")
    current = budget.current()
    if not current or current[0] <= dt.date.today().isoformat():
        print("OpenAIの請求画面で無料残高・期限を確認してください。有料残高なし・自動購入オフの組織を使用します。")
        amount = Decimal(input("今回使用できる無料残高（USD、最大100）: ").strip())
        expires = dt.date.fromisoformat(input("その残高の有効期限（YYYY-MM-DD）: ").strip())
        budget.activate(expires, amount)
    key = os.environ.get("OPENAI_API_KEY") or getpass.getpass("OpenAI APIキー（非表示、この起動中のみ）: ")
    if not key.strip():
        sys.exit("APIキーが未設定です。")
    with ThreadingHTTPServer(("127.0.0.1", PORT), Handler) as server:
        server.origin = "chrome-extension://" + extension_id
        server.key, server.budget = key.strip(), budget
        print(f"Paper Margins API を起動しました（{HOST}）。終了するには Ctrl+C。", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except (ValueError, ArithmeticError, OSError) as error:
        sys.exit(str(error))
