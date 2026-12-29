# homebridge-pyrisco

Control a Risco alarm system from the Apple Home app. Each partition of the panel becomes a HomeKit
security system you can arm and disarm, and each zone becomes a sensor you can use in automations.

The plugin is a TypeScript translation of [pyrisco](https://github.com/OnFreund/pyrisco), the library
behind Home Assistant's Risco integration. It talks to the panel in either of the ways pyrisco does:

- **Local**: directly to the panel over your network. Updates are instant and keep working when the
  internet or Risco's servers are down.
- **Risco Cloud**: through `riscocloud.com`, using your Risco app login.

Supported panels are those pyrisco supports: LightSYS, LightSYS+, LightSYS Air, Agility, Agility 4,
WiComm, WiComm Pro, and ProSYS Plus / GT Plus.

> **Early version.** The plugin is tested against pyrisco's simulated panel and a simulated Risco
> Cloud, but has had little use with real panels so far. If something doesn't work, please
> [open an issue](https://github.com/royhoshen2023/pyrisco-homebridge/issues) with the lines from the
> Homebridge log that start with `[Risco]`.

## In the Home app

| On the panel | In HomeKit |
| --- | --- |
| Each partition | A **security system** with Away, Home, Night and Off. It shows **Triggered** during an alarm. |
| Each zone | A **motion**, **contact** or **occupancy sensor**, your choice per zone. It shows **low battery** (local connection only) and appears inactive while the zone is bypassed. |
| Each zone, if you turn it on | A **bypass switch** |

You choose what Away, Home and Night each do on the panel: full arm, partial (stay) arm, or arming one
of groups A to D. You can hide modes you don't use.

When the panel can't be reached, its accessories show **No Response** and the plugin keeps trying to
reconnect. Over Risco Cloud this includes the panel being offline from the cloud: the cloud's last
known state is not shown as current, and Home app commands are refused until the panel answers again. Panel troubles (AC power, low battery, box tamper and so on) and the panel's event messages
are written to the Homebridge log.

## Requirements

- Homebridge 1.8 or later (Homebridge 2 works)
- Node.js 22 (22.12 or later), 24 or 26
- For a local connection: the panel connected to your network (through its IP or Wi-Fi module) and
  reachable from the Homebridge machine, and the panel's remote access code
- For Risco Cloud: a working Risco app login and your panel PIN

## Installation

1. In the Homebridge UI, open **Plugins**.
2. Search for `homebridge-pyrisco` and click **Install**.
3. Restart Homebridge when asked. The log should include `Loaded plugin: homebridge-pyrisco`.

Without the Homebridge UI, install it from the command line instead, then restart Homebridge:

```bash
npm install -g homebridge-pyrisco
```

**Updating:** when a new version is out, the Homebridge UI shows an **Update** button on the plugin.
What changed in each version is in [CHANGELOG.md](CHANGELOG.md) and on the
[releases page](https://github.com/royhoshen2023/pyrisco-homebridge/releases).

### Switching from a GitHub install

If you installed an early copy straight from GitHub, replace it with the published version. Your
settings are kept.

1. In the Homebridge UI, open the **Terminal** from the menu at the top right and run:

   ```bash
   npm uninstall homebridge-pyrisco
   ```

2. Install it again from **Plugins** as above, and restart Homebridge.

### Trying unreleased changes

To test fixes that are on GitHub but not yet released, run this in the Homebridge UI **Terminal**, then
restart Homebridge:

```bash
npm install github:royhoshen2023/pyrisco-homebridge#latest
```

It compiles the plugin during install, which takes a minute or two. Go back to the released version by
following [Switching from a GitHub install](#switching-from-a-github-install).

## Setup

In the Homebridge UI, open **Plugins**, find **Risco Alarm (pyrisco)** and click **Settings**. Choose
the connection, fill in its fields, save, and restart Homebridge.

On a successful start the log shows something like:

```
[Risco] Connected to LightSys panel 12345678901 (firmware 6.07): 1 partition(s), 12 zone(s).
[Risco] Adding partition 1: Home
[Risco] Adding zone 1: Front door
```

The partitions and zones then appear in the Home app under your Homebridge bridge. Zones show as motion
sensors at first; see [Zones](#zones) to show doors and windows as contact sensors.

### Local connection

| Setting | What to enter |
| --- | --- |
| Panel IP address | The panel's address on your network, for example `192.168.1.110`. Give the panel a fixed address in your router so it doesn't change. |
| Panel port | `1000` unless your installer changed it |
| Remote access code | The panel's remote access code, `5678` by default on many panels. This is not your user code. |

The panel accepts only **one** local connection at a time. Close Risco's configuration software, and
don't connect Home Assistant or a second Homebridge to the same panel at the same time.

### Risco Cloud

| Setting | What to enter |
| --- | --- |
| User name and password | Your Risco app (Risco Cloud) login |
| PIN | The code you use to arm and disarm |

If your account has several sites, the first one is used.

### Arm modes

Under **HomeKit**, choose what each Home app mode does:

| Mode | Default | Choices |
| --- | --- | --- |
| Away | Full arm | Full arm, partial (stay) arm, arm group A, B, C or D, or hide |
| Home | Partial (stay) arm | (same) |
| Night | Hidden | (same) |

For example, to use Night for a group that covers the ground floor, set Night to **Arm group A**.

### Zones

**Show zones as** sets the sensor type for every zone. To change single zones, add them under
**Zones** by number, with a sensor type, a name, or both. Choose **Hidden** for zones you don't want in
HomeKit, such as panic buttons or sirens.

Zone numbers start at **1** for a local connection and at **0** for Risco Cloud, as the panel and the
cloud number them.

**Add a bypass switch to each zone** adds a switch next to each sensor. Turning it on bypasses the
zone; turning it off removes the bypass.

### Advanced (local connection)

| Setting | Default | When to change it |
| --- | --- | --- |
| Label encoding | `utf-8` | Zone names look garbled. Try the encoding your panel uses, for example `windows-1255` for Hebrew. |
| Commands in flight | `4` | The panel drops answers or the connection keeps resetting. Try `1`. |
| Delay after connecting | `0` | The panel ignores the first commands after connecting. Try `1` or `2` seconds. |

### Configuration in `config.json`

The settings form writes a platform block like this one. Every option is shown; only `platform`,
`connection` and that connection's fields are required.

```json
{
  "platform": "RiscoPanel",
  "name": "Risco",
  "connection": "local",
  "host": "192.168.1.110",
  "port": 1000,
  "code": "5678",
  "armModes": { "away": "arm", "stay": "partial", "night": "none" },
  "defaultSensor": "motion",
  "zones": [
    { "id": 3, "sensor": "contact", "name": "Front door" },
    { "id": 7, "sensor": "none" }
  ],
  "bypassSwitches": false,
  "logEvents": true,
  "encoding": "utf-8",
  "concurrency": 4,
  "communicationDelay": 0
}
```

For Risco Cloud, use `"connection": "cloud"` with `username`, `password`, `pin` and, optionally,
`language` (default `en`) in place of `host`, `port` and `code`.

| Option | Values |
| --- | --- |
| `armModes.away`, `.stay`, `.night` | `arm`, `partial`, `group-A` to `group-D`, or `none` to hide the mode |
| `defaultSensor`, `zones[].sensor` | `motion`, `contact`, `occupancy`, or `none` to hide |
| `logEvents` | `true` to log the panel's event messages |

## Troubleshooting

All of the plugin's log lines start with `[Risco]`.

| Log message | What it means |
| --- | --- |
| `Cannot connect to the panel at …: … Retrying in 10 s.` | The panel didn't answer or refused the session. Check the address and port, and that nothing else is connected to the panel. The plugin keeps retrying, waiting longer each time, up to 5 minutes. |
| `The panel rejected the access code.` | The remote access code is wrong. The plugin stops trying, because each attempt records a wrong-code event on the panel. Fix the code and restart Homebridge. |
| `Not reconnecting for another … s: the last … sessions were lost soon after connecting` | The connection keeps dropping right after it opens. The plugin waits before reconnecting so it doesn't hammer the panel. This usually means another program is connected, or the panel needs a lower **Commands in flight**. |
| `Connection lost: …; reconnecting` | The connection dropped. Accessories show No Response until it's back. |
| `Panel troubles: …` | The panel reports a trouble condition, such as AC power or low battery. |
| `Invalid config: …` | A setting is missing or wrong, for example cloud mode without a PIN. The plugin doesn't start, and its accessories show No Response until you fix the setting and restart Homebridge. |
| `Risco Cloud refused the login` | The cloud user name, password or PIN is wrong. Fix it and restart Homebridge. |
| `ERROR LOADING PLUGIN homebridge-pyrisco` … `dist/index.js` | A copy installed from GitHub wasn't compiled. Reinstall the published version as in [Switching from a GitHub install](#switching-from-a-github-install). |

**Accessories you removed from the panel or hid in the settings** are removed from HomeKit the next
time Homebridge starts and connects. A zone that disappears only during a reconnect is kept, so a brief
problem never deletes its automations. So is a zone or partition the panel refuses to describe at
startup: only one the panel reports as unused is removed. Until the panel describes it, it shows No
Response.

**Arming from the Home app** shows "Arming…" while the command is sent. If the panel refuses (for
example, because a zone is open), the Home app goes back to the previous state and the log says why.
Over the local connection the panel doesn't report its exit delay, so during the countdown the Home app
may briefly show Off before it shows the partition armed. Over Risco Cloud it keeps showing "Arming…"
until the exit delay ends.

## Development

```bash
git clone https://github.com/royhoshen2023/pyrisco-homebridge
cd pyrisco-homebridge
npm install
npm run lint
npm run build
npm test
```

`npm run watch` runs Homebridge with `test/hbConfig`. Put your panel's address and code there first.

### Tests

- The frame encoding, checksum table and encryption match pyrisco byte for byte
  (`test/fixtures/pyrisco_vectors.json`, regenerated by `test/fixtures/make_vectors.py`).
- The local connection is tested over real TCP against pyrisco's own simulated panel. The tests cover
  connecting, arming, status updates, bypass, a wrong code, a reset connection, a silent link,
  corrupted frames, and panels that pad their answers.
- The Risco Cloud connection is tested against a fake cloud server. The tests cover login, commands,
  the fallback to the cloud's cached state, an expired session, and the event stream.

The local-connection tests need Python 3 with `aiohttp` and a pyrisco checkout. Without
`PYRISCO_PATH` they are skipped.

```bash
git clone https://github.com/OnFreund/pyrisco ../pyrisco
pip install aiohttp
PYRISCO_PATH=../pyrisco npm test
```

CI runs lint, build and all the tests on Node 22, 24 and 26.

### Code layout

| Path | Contents | pyrisco original |
| --- | --- | --- |
| `src/lib/common.ts` | Shared types and errors | `pyrisco/common.py` |
| `src/lib/local/crypt.ts` | Frame encoding, checksum and encryption | `local/risco_crypt.py` |
| `src/lib/local/socket.ts` | The panel session: command ids, timeouts, keep-alive, reconnect pacing | `local/risco_socket.py` |
| `src/lib/local/riscoLocal.ts` | Login, reading zones and partitions, status updates | `local/risco_local.py` |
| `src/lib/local/panels.ts`, `models.ts` | Panel models, zones, partitions, system | `local/panels.py`, `zone.py`, `partition.py`, `system.py` |
| `src/lib/cloud/riscoCloud.ts` | Risco Cloud API and event stream | `cloud/*.py` |
| `src/backend.ts` | Keeps either connection alive for the platform | (new) |
| `src/config.ts` | Checks the config and fills in defaults | (new) |
| `src/platform.ts`, `src/accessories/` | The Homebridge platform and accessories | (new) |

The translation keeps pyrisco's handling of lost answers, unreadable frames, stale encryption after a
reconnect, and the pacing that keeps a failing panel from being reconnected to in a tight loop.

## Credits and license

The panel and cloud protocols are pyrisco's work, by On Freund and its contributors.

This plugin is licensed under Apache-2.0; see [LICENSE](LICENSE). The code in `src/lib` is translated
from pyrisco, which is MIT-licensed; its notice is in [NOTICE](NOTICE).

This project is not affiliated with, endorsed by or supported by RISCO Group. Risco and the names of
Risco products are trademarks of RISCO Group, used here only to say which systems the plugin works
with. The Risco Cloud connection uses an unofficial interface that Risco may change at any time.
