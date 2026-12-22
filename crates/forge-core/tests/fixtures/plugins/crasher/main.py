import os
from forge_plugin import Plugin
p = Plugin()
@p.command("crash")
def crash(params):
    os._exit(3)
@p.command("ping")
def ping(params):
    return "pong"
p.run()
