"""Regenerates pyrisco_vectors.json from pyrisco's own RiscoCrypt.

Usage: python3 -I make_vectors.py <path to a pyrisco checkout> > pyrisco_vectors.json
"""

import base64
import json
import sys

sys.path.insert(0, sys.argv[1])
from pyrisco.local import risco_crypt  # noqa: E402
from pyrisco.local.risco_crypt import RiscoCrypt  # noqa: E402

c = RiscoCrypt()
c.set_panel_id(0x15)
commands = [(1, 'RID'), (2, 'LCL'), (3, 'RMT=1234'), (17, 'ZSTT*16?'), (49, 'CLOCK'), (10, 'ZLBL*3?'),
            (3, '\x02\x03\x10weird')]
vectors = [{'id': i, 'cmd': cmd, 'plain': c.encode(i, cmd).hex(), 'enc': c.encode(i, cmd, True).hex()}
           for i, cmd in commands]
table = list(map(int, base64.b64decode(risco_crypt.CRC_ARRAY_BASE64).decode()[1:-1].split(',')))
json.dump({
    'vectors': vectors,
    'crc_table': table,
    'pseudo_15': list(RiscoCrypt._create_pseudo_buffer(0x15)),
    'pseudo_big': list(RiscoCrypt._create_pseudo_buffer(0xABCD1234)),
}, sys.stdout)
