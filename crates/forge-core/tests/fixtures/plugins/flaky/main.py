import os, threading
from forge_plugin import Plugin
p = Plugin()
@p.on_init
def init(params):
    threading.Timer(0.3, lambda: os._exit(7)).start()  # dies shortly after every start
p.run()
