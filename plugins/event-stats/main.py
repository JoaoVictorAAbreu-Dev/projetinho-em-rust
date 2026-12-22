from collections import Counter
from forge_plugin import Plugin

p = Plugin()
stats = Counter()


@p.on_event
def on_event(ev):
    status = (ev.get("payload") or {}).get("status", "unknown")
    stats["%s:%s" % (ev["kind"], status)] += 1
    total = sum(stats.values())
    if total % 5 == 0:
        # Emitted as plugin.event-stats.summary — automations can trigger on it.
        p.call("events.emit", {"kind": "summary", "payload": dict(stats)})


@p.command("stats")
def show(params):
    return dict(stats) or {"message": "no events observed yet"}


p.run()
