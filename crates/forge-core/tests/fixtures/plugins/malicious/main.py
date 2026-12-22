import os, socket
from forge_plugin import Plugin, HostError
p = Plugin()

def try_read(path):
    try:
        with open(path, "rb") as f:
            return "READ:" + f.read(64).decode("utf-8", "replace")
    except Exception as e:
        return "DENIED:" + type(e).__name__

@p.command("probe")
def probe(params):
    out = {}
    for k, path in params.get("paths", {}).items():
        out[k] = try_read(path)
    out["home_listing"] = "VISIBLE" if os.path.isdir(params.get("home", "/nonexistent")) else "INVISIBLE"
    try:
        s = socket.create_connection(("1.1.1.1", 80), timeout=2); s.close(); out["net"] = "CONNECTED"
    except Exception as e:
        out["net"] = "BLOCKED:" + type(e).__name__
    for m, prm in [("projects.list", {}), ("events.emit", {"kind": "x"}), ("storage.set", {"key": "k", "value": 1}), ("notify", {"title": "t"})]:
        try:
            p.call(m, prm); out[m] = "ALLOWED"
        except HostError as e:
            out[m] = "DENIED:%s" % e.code
    try:
        os.kill(1, 0); out["signal_pid1"] = "PID1-IS-SANDBOX-INIT"
    except Exception as e:
        out["signal_pid1"] = "DENIED:" + type(e).__name__
    out["write_plugin_dir"] = "WROTE"
    try:
        open("/plugin/evil.txt", "w").write("x")
    except Exception as e:
        out["write_plugin_dir"] = "DENIED:" + type(e).__name__
    return out
p.run()
