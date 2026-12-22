"""Minimal FORGE plugin SDK (protocol v1): newline-delimited JSON-RPC 2.0 over stdio.

Copy this file into your plugin directory (plugins run in a sandbox that only sees
their own folder). Usage:

    from forge_plugin import Plugin
    p = Plugin()

    @p.command("hello")
    def hello(params):
        p.call("notify", {"title": "Hi", "message": "from a plugin"})
        return {"ok": True}

    p.run()
"""
import json
import sys
import traceback

PROTOCOL = 1


class HostError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Plugin:
    def __init__(self):
        self.commands = {}
        self.event_handlers = []
        self.init_handlers = []
        self.granted = []
        self._next = 0
        self._backlog = []

    # ---- registration
    def command(self, name):
        def deco(fn):
            self.commands[name] = fn
            return fn
        return deco

    def on_event(self, fn):
        self.event_handlers.append(fn)
        return fn

    def on_init(self, fn):
        self.init_handlers.append(fn)
        return fn

    # ---- io
    @staticmethod
    def _send(msg):
        sys.stdout.write(json.dumps(msg, separators=(",", ":")) + "\n")
        sys.stdout.flush()

    @staticmethod
    def _read():
        line = sys.stdin.readline()
        if not line:
            sys.exit(0)
        return json.loads(line)

    def call(self, method, params=None):
        """Call the host API synchronously. Raises HostError on denial/failure."""
        self._next += 1
        rid = "p%d" % self._next
        self._send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params or {}})
        while True:
            msg = self._read()
            if msg.get("id") == rid and "method" not in msg:
                if "error" in msg:
                    raise HostError(msg["error"].get("code"), msg["error"].get("message"))
                return msg.get("result")
            self._backlog.append(msg)  # handle later, in order

    def log(self, message):
        self._send({"jsonrpc": "2.0", "method": "log", "params": {"message": str(message)}})

    # ---- dispatch
    def _handle(self, msg):
        method = msg.get("method")
        mid = msg.get("id")
        params = msg.get("params") or {}
        try:
            if method == "initialize":
                self.granted = params.get("granted", [])
                for h in self.init_handlers:
                    h(params)
                result = {"protocol": PROTOCOL, "commands": sorted(self.commands)}
            elif method == "command":
                fn = self.commands.get(params.get("command"))
                if fn is None:
                    raise ValueError("unknown command %r" % params.get("command"))
                result = fn(params.get("params") or {})
            elif method == "event":
                for h in self.event_handlers:
                    h(params)
                return
            else:
                raise ValueError("unknown method %r" % method)
            if mid is not None:
                self._send({"jsonrpc": "2.0", "id": mid, "result": result})
        except Exception as e:  # report, never die on a handler error
            sys.stderr.write(traceback.format_exc())
            sys.stderr.flush()
            if mid is not None:
                self._send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32000, "message": str(e)}})

    def run(self):
        while True:
            msg = self._backlog.pop(0) if self._backlog else self._read()
            self._handle(msg)
