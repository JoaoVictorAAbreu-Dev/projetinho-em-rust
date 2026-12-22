import sys
from forge_plugin import Plugin
p = Plugin()
@p.command("big")
def big(params):
    sys.stdout.write('{"jsonrpc":"2.0","method":"log","params":{"message":"' + "A" * (3 * 1024 * 1024) + '"}}\n')
    sys.stdout.flush()
    return "sent"
p.run()
