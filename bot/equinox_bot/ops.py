"""Operations: alerts to a webhook, the status file (the bot's heartbeat), and a tiny read-only HTTP
server that publishes it so the site can show when the desk last ran.

ALERT_WEBHOOK_URL takes a Discord or Slack incoming webhook, or Telegram's
https://api.telegram.org/bot<token>/sendMessage with ALERT_CHAT_ID set. The body carries the
message as `content` (Discord), `text` (Slack, Telegram) and `chat_id` when given.
"""
from __future__ import annotations

import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import requests

ALERT_EVENTS = {"error", "kill_switch", "unwind_incomplete", "distribution_due", "low_margin", "derisk",
                "action_needed", "stray", "capital_unknown"}


class Alerter:
    """Posts alertable events to a webhook, at most once per `every` seconds for the same event and subject."""

    def __init__(self, url: str = "", chat_id: str = "", every: float = 900.0, post=None, clock=time.time):
        self.url = url
        self.chat_id = chat_id
        self.every = every
        self.post = post or (lambda u, body: requests.post(u, json=body, timeout=5))
        self.clock = clock
        self.sent: dict[str, float] = {}

    @staticmethod
    def text(event: str, kw: dict) -> str:
        bits = " ".join(f"{k}={v}" for k, v in kw.items() if k not in ("message",))
        msg = kw.get("message")
        return f"Equinox bot: {event}" + (f": {msg}" if msg else "") + (f" ({bits})" if bits else "")

    def send(self, event: str, kw: dict) -> bool:
        if not self.url or event not in ALERT_EVENTS:
            return False
        subject = kw.get("venue") or kw.get("market") or kw.get("action") or kw.get("code") or ""
        key = f"{event}|{subject}"
        now = self.clock()
        if now - self.sent.get(key, -1e18) < self.every:
            return False
        self.sent[key] = now
        text = self.text(event, kw)[:1800]
        body = {"content": text, "text": text}
        if self.chat_id:
            body["chat_id"] = self.chat_id
        try:
            self.post(self.url, body)
        except Exception as e:  # noqa: BLE001 - a failed alert is logged, never raised
            print(json.dumps({"t": round(now), "event": "error", "action": "alert", "error": f"{type(e).__name__}: {e}"}), flush=True)
            return False
        return True


def write_status(path: str, status: dict) -> None:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(status, f, separators=(",", ":"), default=str)
    os.replace(tmp, path)


def serve_status(path: str, port: int) -> ThreadingHTTPServer:
    """GET / or /status returns the status file. Read-only; nothing else is served."""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            if self.path.split("?")[0] not in ("/", "/status", "/status.json"):
                self.send_error(404)
                return
            try:
                with open(path, "rb") as f:
                    body = f.read()
                code = 200
            except OSError:
                body, code = b'{"state":"starting"}', 503
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *a):  # keep stdout for the bot's JSON log
            pass

    srv = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv
