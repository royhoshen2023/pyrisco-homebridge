# homebridge-pyrisco

A [Homebridge](https://homebridge.io) plugin for Risco alarm systems: LightSYS, LightSYS+, LightSYS Air,
Agility, WiComm, WiComm Pro, and ProSYS Plus / GT Plus.

It is a TypeScript translation of [pyrisco](https://github.com/OnFreund/pyrisco), the library behind Home
Assistant's Risco integration, and connects in either of the two ways pyrisco does:

- **Local**: a direct TCP connection to the panel on your network. Updates arrive instantly and nothing
  depends on Risco's servers.
- **Risco Cloud**: through `riscocloud.com`, with updates pushed over the cloud's event stream.

## What appears in HomeKit

| Panel | HomeKit |
| --- | --- |
| Each partition | A **Security System**: away, home (stay), night and off, plus "Triggered" during an alarm |
| Each zone | A **motion**, **contact** or **occupancy sensor**, with low battery (local only) and an inactive status while bypassed |
| Each zone, optionally | A **bypass switch** |

When the panel cannot be reached, its accessories show "No Response" until the plugin reconnects.
Panel troubles (AC power, low battery, box tamper and so on) and panel events are written to the
Homebridge log.

## Installation

Install it from the Homebridge UI by searching for `homebridge-pyrisco`, or:

```bash
npm install -g homebridge-pyrisco
```

Then configure it in the Homebridge UI, or add a platform to `config.json` as below.

## Configuration

### Local connection

```json
{
  "platform": "RiscoPanel",
  "name": "Risco",
  "connection": "local",
  "host": "192.168.1.50",
  "port": 1000,
  "code": "5678"
}
```

`code` is the panel's remote access code (5678 by default on many panels). The panel's IP module must
be enabled for remote software access on that port. Risco panels accept only one local connection at
a time, so stop any other software that keeps a session open (Risco's configuration software, another
Home Assistant or Homebridge instance).

If the panel rejects the code, the plugin stops trying and logs an error, because every attempt
records a wrong-code event on the panel. Fix the code and restart Homebridge.

### Risco Cloud

```json
{
  "platform": "RiscoPanel",
  "name": "Risco",
  "connection": "cloud",
  "username": "you@example.com",
  "password": "your-risco-cloud-password",
  "pin": "1234"
}
```

The first site on the account is used.

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `armModes.away` | `arm` | What HomeKit's **Away** does |
| `armModes.stay` | `partial` | What HomeKit's **Home** does |
| `armModes.night` | `none` | What HomeKit's **Night** does |
| `defaultSensor` | `motion` | How zones appear: `motion`, `contact`, `occupancy` or `none` (hidden) |
| `zones` | `[]` | Per-zone `sensor` type and `name`, by zone `id` |
| `bypassSwitches` | `false` | Add a bypass switch to every zone |
| `logEvents` | `true` | Log the panel's event messages |
| `encoding` | `utf-8` | Local only: how the panel encodes names, for example `windows-1255` |
| `concurrency` | `4` | Local only: commands that may wait for an answer at once |
| `communicationDelay` | `0` | Local only: seconds to wait after connecting before the first command |
| `language` | `en` | Cloud only |

An arm mode is one of `arm` (full), `partial` (stay), `group-A` to `group-D` (arm one group), or
`none`, which hides that mode in the Home app. For example, to use Night for group A:

```json
"armModes": { "away": "arm", "stay": "partial", "night": "group-A" }
```

Zone numbers start at 1 for a local connection and at 0 for Risco Cloud, as the panel and the cloud
number them. For example, to show zone 3 as a door and hide zone 7:

```json
"zones": [
  { "id": 3, "sensor": "contact", "name": "Front door" },
  { "id": 7, "sensor": "none" }
]
```

## How the code is organised

| Path | What it is | pyrisco original |
| --- | --- | --- |
| `src/lib/common.ts` | Shared types and errors | `pyrisco/common.py` |
| `src/lib/local/crypt.ts` | Framing, CRC and panel-id encryption | `local/risco_crypt.py` |
| `src/lib/local/socket.ts` | Command ids, timeouts, keep-alive, reconnect pacing | `local/risco_socket.py` |
| `src/lib/local/riscoLocal.ts` | Login, discovery, status pushes | `local/risco_local.py` |
| `src/lib/local/panels.ts`, `models.ts` | Panel models, zones, partitions, system | `local/panels.py`, `zone.py`, `partition.py`, `system.py` |
| `src/lib/cloud/riscoCloud.ts` | Risco Cloud API and event stream | `cloud/*.py` |
| `src/backend.ts` | Keeps either connection alive for the platform | (new) |
| `src/platform.ts`, `src/accessories/` | The Homebridge platform and accessories | (new) |

The translation keeps pyrisco's behaviour, including its handling of lost answers, unreadable frames,
stale encryption after a reconnect, and the pacing that stops a failing panel from being reconnected
to in a tight loop.

## Development

```bash
npm install
npm run lint
npm run build
npm test
```

The tests check that:

- frames, the CRC table and the encryption keystream are byte-identical to pyrisco's
  (`test/fixtures/pyrisco_vectors.json`, regenerated by `test/fixtures/make_vectors.py`);
- the local connection works over real TCP against **pyrisco's own scripted test panel**: arming,
  pushes, bypass, a wrong code, a reset connection, a silent link and a desynchronised session;
- the cloud connection works against a fake Risco Cloud server: login, commands, fallback to cached
  state, session expiry and the event stream.

The local tests need Python 3 with `aiohttp` and a pyrisco checkout; without `PYRISCO_PATH` they are
skipped:

```bash
git clone https://github.com/OnFreund/pyrisco ../pyrisco
pip install aiohttp
PYRISCO_PATH=../pyrisco npm test
```

`npm run watch` runs Homebridge with `test/hbConfig`; set your panel's address and code there first.

## License

Apache-2.0, see [LICENSE](LICENSE). The code in `src/lib` is translated from pyrisco, which is
MIT-licensed; its notice is in [NOTICE](NOTICE).
