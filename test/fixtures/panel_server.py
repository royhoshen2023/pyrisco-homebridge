"""Runs pyrisco's ScriptedPanel (tests/scripted_panel.py) for the Node tests.

Usage: python3 panel_server.py <path to a pyrisco checkout> [options as JSON]

Prints "PORT <n>" once listening, then reads one JSON command per line on
stdin and answers each with one JSON line on stdout.
"""

import asyncio
import json
import sys

sys.path.insert(0, sys.argv[1])
sys.path.insert(0, sys.argv[1] + '/tests')
from scripted_panel import ScriptedPanel  # noqa: E402


async def main():
  options = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
  panel = ScriptedPanel(
      zones=options.get('zones', (1, 2, 3)),
      partitions=options.get('partitions', (1,)),
      panel_id=options.get('panel_id', 0x15),
      code=options.get('code', '1234'))
  panel.panel_type = options.get('panel_type', 'RP432')
  panel.labels = {int(k): v for k, v in options.get('labels', {}).items()}
  panel.statuses = {int(k): v for k, v in options.get('statuses', {}).items()}
  # Raw ZTYPE answers by zone, e.g. {"1": " 5"}, as some panels pad them.
  zone_types = {int(k): v for k, v in options.get('zone_types', {}).items()}
  if zone_types:
    answer = panel._answer

    def _answer(command):
      key = command.rstrip('?')
      if key.startswith('ZTYPE*') and key[6:].isdigit() and int(key[6:]) in zone_types:
        return f'ZTYPE{key[6:]}={zone_types[int(key[6:])]}'
      return answer(command)
    panel._answer = _answer
  await panel.start()
  print(f'PORT {panel.port}', flush=True)

  loop = asyncio.get_running_loop()
  reader = asyncio.StreamReader()
  await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
  while True:
    line = await reader.readline()
    if not line:
      break
    cmd = json.loads(line)
    op = cmd['op']
    result = None
    if op == 'push':
      panel.push(cmd['body'])
    elif op == 'close':
      panel.close_sessions()
    elif op == 'reset':
      panel.reset_sessions()
    elif op == 'silent':
      panel.go_silent()
    elif op == 'desync':
      panel.desync_sessions()
    elif op == 'rule':
      panel.rules[cmd['command']] = cmd['action']
    elif op == 'clear_rules':
      panel.rules.clear()
    elif op == 'received':
      result = [s.received for s in panel.sessions]
    elif op == 'state':
      result = {
          'open_sessions': len(panel.open_sessions),
          'sessions': len(panel.sessions),
          'bad_crc': sum(s.bad_crc for s in panel.sessions),
          'statuses': {str(k): v for k, v in panel.statuses.items()},
          'partition_flags': {str(k): v for k, v in panel.partition_flags.items()},
      }
    print(json.dumps({'ok': True, 'result': result}), flush=True)
  await panel.stop()


asyncio.run(main())
