# Changelog

## 0.1.4

### Fixed

- **Accessories are kept for zones the panel refuses to describe.** If the panel refused a zone's
  type or status twice when Homebridge started, the zone was left out and its accessory was removed
  from HomeKit, with its room and automations. Such zones, and partitions the panel refuses to
  describe, now keep their accessories, which show No Response until the panel describes them. Only a
  zone the panel reports as unused is removed.
- **An unknown label encoding is a settings error.** A wrong `encoding` used to fail each connection
  attempt after it had opened, leaving the connection open with nothing watching it, which could stop
  Homebridge. The setting is now checked when the settings are read. If it's wrong, the plugin logs
  `Invalid config` and doesn't connect, so no connection is left open.
- **Risco Cloud: only a wrong login stops the retries.** Any answer to the login without an access
  token, such as a server error, was taken as a wrong user name or password, and the plugin stopped
  trying until Homebridge restarted. Now only an answer that says the login is wrong does that.
  Anything else is retried, with the usual growing wait.

## 0.1.3

### Fixed

- **No Response when the settings are incomplete.** With a setting missing or wrong, for example
  cloud mode without a PIN, the plugin doesn't start. Accessories saved from an earlier run were left
  without handlers, so the Home app showed their old alarm and sensor states as if they were live, and
  accepted arm, disarm and bypass without sending anything to the panel. They now show No Response and
  refuse commands until the settings are fixed. They're kept, with their rooms, names and automations.

## 0.1.2

### Fixed

- **Risco Cloud: No Response while the panel is offline.** When the panel isn't connected to Risco
  Cloud, the cloud answers with its last known state. The plugin showed that state as if it were
  live, and checked arm, disarm and bypass commands against it. Accessories now show No Response
  until the panel answers again, as the README says. Commands are refused while it's offline, and a
  command answer that comes from the cloud's cache is reported as failed instead of shown. The plugin
  asks Risco Cloud again every minute, and when the event stream says the panel went offline or came
  back.
- **Accessories are no longer removed after an incomplete first answer.** If the first Risco Cloud
  answer had no list of partitions or zones, every cached accessory was removed from HomeKit, with its
  room, name and automations. The plugin now waits for an answer with both lists. Also, for either
  connection, it never removes accessories based on an answer with no partitions.

## 0.1.1

### Fixed

- Errors while setting up or updating HomeKit accessories, and unexpected errors in the background
  connection tasks, are now caught and written to the Homebridge log instead of escaping as unhandled
  errors. The connection keeps running. Homebridge's verified-plugin rules require this.

### Documentation

- The README now installs the plugin from the Homebridge UI plugin search. It also explains how to
  replace an early copy installed from GitHub, and how to try unreleased changes.
- The README states that the project is not affiliated with RISCO Group.

## 0.1.0 (first release)

The first release of homebridge-pyrisco: Risco alarm systems in the Apple Home app, through a
TypeScript translation of [pyrisco](https://github.com/OnFreund/pyrisco), the library behind Home
Assistant's Risco integration.

This is an early version. It is tested against pyrisco's simulated panel and a simulated Risco Cloud,
but has had little use with real panels. Please
[report problems](https://github.com/royhoshen2023/pyrisco-homebridge/issues) with the lines from the
Homebridge log that start with `[Risco]`.

### Connections

- **Local**: connects directly to the panel over your network, with the panel's remote access code.
  Status changes arrive instantly.
- **Risco Cloud**: connects through `riscocloud.com` with your Risco app login and PIN. Status changes
  arrive over the cloud's event stream.
- Supported panels: LightSYS, LightSYS+, LightSYS Air, Agility, Agility 4, WiComm, WiComm Pro, and
  ProSYS Plus / GT Plus.

### In the Home app

- Each partition is a **security system** with Away, Home, Night and Off, and shows **Triggered**
  during an alarm.
- You choose what Away, Home and Night do: full arm, partial (stay) arm, or arming one of groups A to
  D. Unused modes can be hidden.
- Each zone is a **motion**, **contact** or **occupancy sensor**, chosen for all zones or zone by zone,
  or hidden. Zones show low battery (local connection) and appear inactive while bypassed.
- Optional **bypass switch** for every zone.

### Reliability

- When the panel can't be reached, accessories show **No Response**, and the plugin reconnects on its
  own, waiting longer between attempts up to 5 minutes.
- Keeps pyrisco's protection against a dropping connection: lost answers, unreadable frames and stale
  encryption after a reconnect close the session cleanly, and a panel that keeps dropping is not
  reconnected to in a tight loop.
- A wrong local access code stops the retries, because each attempt records a wrong-code event on the
  panel.
- Panel troubles (AC power, low battery, box tamper and so on) and panel events are written to the
  Homebridge log.

### Setup

- Settings form in the Homebridge UI.
- Requires Homebridge 1.8 or later (Homebridge 2 works) and Node.js 22 (22.12 or later), 24 or 26.

### Fixed before release

- Panels that pad their zone type answers with a space (for example ` 5`) failed to connect with
  "Unreadable zone type". Zone types are now read whole, as pyrisco does, which also fixes two-digit
  zone types.
- Installing straight from GitHub left the plugin uncompiled, so Homebridge could not load it.

### Known limitations

- Risco Cloud uses the first site on the account.
- Low battery for zones is only reported over the local connection.
- The local connection doesn't report the panel's exit delay. If the panel sends a status update during
  the countdown, the Home app may briefly show Off before it shows the partition armed.
- Night mode mapped to a group, and the Risco Cloud connection, have not yet been tried on a real
  panel.
