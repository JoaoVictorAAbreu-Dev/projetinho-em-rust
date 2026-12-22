from forge_plugin import Plugin
p = Plugin()
seen = []
@p.on_event
def ev(e):
    seen.append(e["kind"])
@p.command("projects")
def projects(params):
    return p.call("projects.list")
@p.command("store")
def store(params):
    p.call("storage.set", {"key": "a", "value": params.get("v")})
    return p.call("storage.get", {"key": "a"})
@p.command("emit")
def emit(params):
    return p.call("events.emit", {"kind": params.get("kind", "hello"), "payload": {"n": 1}})
@p.command("seen")
def get_seen(params):
    return seen
p.run()
