import time
from forge_plugin import Plugin
p = Plugin()
@p.command("wait")
def wait(params):
    time.sleep(3600)
p.run()
