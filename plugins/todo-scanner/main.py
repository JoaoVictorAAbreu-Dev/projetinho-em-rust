import os
import re
import time
from forge_plugin import Plugin, HostError

p = Plugin()
MARK = re.compile(rb"\b(TODO|FIXME|HACK|XXX)\b")
SKIP = {".git", "node_modules", "target", "dist", "build", ".venv", "venv", "__pycache__", ".next"}
EXT = {".rs", ".py", ".js", ".jsx", ".ts", ".tsx", ".go", ".java", ".kt", ".rb", ".php", ".c", ".h", ".cpp",
       ".hpp", ".cs", ".swift", ".dart", ".vue", ".svelte", ".sh", ".lua", ".zig", ".ex", ".exs", ".scala"}


def scan_project(path, budget=4000):
    counts = {"TODO": 0, "FIXME": 0, "HACK": 0, "XXX": 0}
    examples = []
    seen = 0
    for root, dirs, files in os.walk(path):
        dirs[:] = [d for d in dirs if d not in SKIP and not d.startswith(".")]
        for f in files:
            if os.path.splitext(f)[1] not in EXT:
                continue
            seen += 1
            if seen > budget:
                return counts, examples, True
            fp = os.path.join(root, f)
            try:
                if os.path.getsize(fp) > 512 * 1024:
                    continue
                with open(fp, "rb") as fh:
                    for i, line in enumerate(fh, 1):
                        for m in MARK.finditer(line):
                            counts[m.group(1).decode()] += 1
                            if len(examples) < 5:
                                examples.append({"file": os.path.relpath(fp, path), "line": i,
                                                 "text": line.decode("utf-8", "replace").strip()[:160]})
            except OSError:
                continue
    return counts, examples, False


@p.command("scan")
def scan(params):
    started = time.time()
    projects = p.call("projects.list")
    results = []
    unreadable = 0
    for pr in projects:
        if not os.path.isdir(pr["path"]):
            unreadable += 1  # outside the read-only mounts granted to this plugin
            continue
        counts, examples, truncated = scan_project(pr["path"])
        total = sum(counts.values())
        results.append({"project": pr["name"], "path": pr["path"], "total": total, "counts": counts,
                        "examples": examples, "truncated": truncated})
    results.sort(key=lambda r: -r["total"])
    summary = {"scanned": len(results), "unreadable": unreadable, "total_markers": sum(r["total"] for r in results),
               "seconds": round(time.time() - started, 2), "top": results[:15]}
    try:
        p.call("storage.set", {"key": "last_scan", "value": summary})
    except HostError as e:
        p.log("storage unavailable: %s" % e)
    try:
        p.call("notify", {"title": "TODO scan finished",
                          "message": "%d markers in %d projects" % (summary["total_markers"], summary["scanned"])})
    except HostError:
        pass
    return summary


@p.command("last")
def last(params):
    return p.call("storage.get", {"key": "last_scan"}) or {"message": "no scan yet"}


p.run()
