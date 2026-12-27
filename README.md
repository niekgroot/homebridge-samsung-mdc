# homebridge-samsung-mdc

## Homebridge plugin

This plugin connects Homebridge to Samsung professional displays (signage, QM/QB/QH, Flip and similar) through Samsung MDC (Multiple Display Control) over the network. Each display appears in HomeKit as a television.

With it, you can control the display from the Apple Home app, the Remote in Control Center, Siri and HomeKit automations:

- Turn the display on and off.
- Choose its input source.
- Set its volume and mute it, and use the Remote's volume buttons.
- Navigate its menus with the Remote (arrows, select, back, info, play/pause) and open its menu with **View TV Settings**.
- See changes made on the display itself, with its remote, or by other MDC clients.

The MDC framing and command codes are the same as [python-samsung-mdc](https://pypi.org/project/python-samsung-mdc/), so a display that works with `samsung-mdc` works with this plugin. [`mdc-cli.js`](#checking-the-connection) checks the connection with the plugin's own client.

### Display setup

On the display (menu names vary by model):

- **MDC connection**: set to RJ45 (LAN), so MDC is accepted over the network on TCP port `1515`. A stable IP address for the display is recommended.
- **Network Standby**: turn on. Without it the display does not answer over the network while it is off, so it can be turned off from HomeKit but not on again. The plugin shows a display that does not answer as off.
- **Display ID**: note it (often `0` or `1`); it must match the plugin's **Display ID**.
- **Secured Protocol**: if it is on (newer firmware), MDC runs over TLS and needs the display's PIN. Set the same PIN in the plugin. If it is off, leave the PIN empty.

### Configuration

Configure the plugin in the Homebridge Config UI. Its settings page has a card per display, with:

- **Name**, **IP address or hostname**, **MDC port**, **Display ID** and **Secured Protocol PIN**.
- **Test**, which reads the display's status, model, serial number and software version, and shows them or the error. It only reads: it never turns the display on or changes it. The page tests each display when it opens.
- **Inputs**: a name and a source each, in the order HomeKit shows them. After a test, an input the display is on that is not listed yet can be added with one click.
- **Advanced**: model, poll interval and response timeout.

Notes below a display say what is wrong with it, such as a missing address, an invalid PIN, or a source chosen twice. A display without a name or address is not saved. Save with the settings window's Save button, then restart Homebridge for the plugin to use the changes. The page sets the platform's `name` (the log prefix) to `Samsung MDC` when it creates the platform entry.

In the Homebridge config, the settings are stored as:

```json
{
    "platform": "SamsungMDC",
    "name": "Samsung MDC",
    "displays": [
        {
            "name": "Meeting Room",
            "host": "172.16.3.40",
            "displayId": 0,
            "inputs": [
                { "name": "Apple TV", "source": "HDMI1" },
                { "name": "Laptop", "source": "HDMI2" },
                { "name": "Signage", "source": "MAGIC_INFO" }
            ]
        }
    ]
}
```

| Option | Default | |
|---|---|---|
| `name` | `Samsung <host>` | Name of the television in HomeKit. |
| `host` | | IP address or hostname of the display. |
| `port` | `1515` | MDC TCP port. |
| `displayId` | `0` | The display's ID. |
| `pin` | | Secured Protocol PIN (4 digits). Only for displays with the Secured Protocol on. |
| `inputs` | HDMI 1, HDMI 2 | Inputs to show, each a `name` and a `source`. |
| `model` | as reported | Model shown in HomeKit. |
| `pollInterval` | `10` | Seconds between status polls (2–300). |
| `timeout` | `5` | Seconds to wait for the display to connect or respond. |

Sources use the names python-samsung-mdc uses: `HDMI1`–`HDMI4`, `DISPLAY_PORT_1`–`DISPLAY_PORT_3`, `DVI`, `PC`, `HD_BASE_T`, `MAGIC_INFO`, `MEDIA_MAGIC_INFO_S`, `URL_LAUNCHER`, `WEB_BROWSER`, `WIDI_SCREEN_MIRRORING`, `INTERNAL_USB`, `PLUG_IN_MODE`, `OCM`, `IWB`, `REMOTE_WORKSPACE`, `TV_DTV`, `COMPONENT`, `AV`, `AV2`, `S_VIDEO`, `SCART1`, `BNC`. Which ones a display has depends on its model; MDC cannot list them, so only configure the ones it has. A source the display refuses is logged as an error. The platform's `name` is used as the log prefix.

### Adding the display to the Home app

HomeKit shows only one television per bridge, so each display is published as a separate accessory and not through the bridge. After restarting Homebridge, add it in the Home app with **Add Accessory** → **More options…**, and enter the Homebridge bridge's setup code (also shown in the log). Do this once per display.

The accessory's identity is its host, port and display ID: changing one of these makes it a new accessory, which has to be added again.

### Accessories and controls

- **Power** (Active) sends MDC power on or off. HomeKit keeps showing the power set from HomeKit until the display reports it, as a display turning on or off can keep reporting its old state, or not answer at all, for several seconds. After power on, the plugin waits 15 seconds before it sends anything else; see [Timing](#timing).
- **Inputs** are shown in the order configured. If the display does not reply in time to an input change, HomeKit keeps showing the chosen input while the plugin checks that the display switches. An input the display refuses is reported straight away. Choosing an input of a display that is off turns it on first, then selects the input once the display has settled, retrying while it is still starting. The PC variants of HDMI sources, which the display reports for some content, are shown as their HDMI input; DVI video as DVI. An input the display reports that is not configured is logged, and HomeKit keeps showing the last configured one.
- **Names and visibility** of the television and its inputs set in the Home app are kept across restarts, in `samsung-mdc/` in the Homebridge storage folder.
- **Speaker**: volume (0–100) and mute. The Home app does not show volume; it is used by the Remote's volume buttons (one step up or down per press), Siri and automations. Displays without audio report none, and are not updated.
- **Remote** keys are sent as MDC virtual remote keys: arrows, Select (Enter), Back (Return), Exit, Info, Rewind and Fast forward. MDC has separate Play and Pause keys, so Play/Pause alternates between them. Keys are sent one at a time, each after the display has replied to the previous one.
- **View TV Settings** in the Home app opens the display's menu.

The plugin polls the display's status (power, volume, mute and input in one MDC command) every `pollInterval` seconds, and soon after each change from HomeKit. Its connection is closed between commands, so other MDC clients (such as MagicInfo or `samsung-mdc`) can reach the display. A display that does not answer is shown as off; the log notes when it stops and starts answering.

### Timing

The plugin follows python-samsung-mdc's timings, which the display's behaviour in tests agrees with. Where python-samsung-mdc has none, the plugin's own are generous, as a slow display is shown correctly a little later, while a timeout shown in HomeKit would be wrong.

| | Plugin | Basis |
|---|---|---|
| Connect, and each reply | 5 seconds (`timeout`) | python-samsung-mdc's default timeout |
| After power on | Nothing is sent for 15 seconds, then the connection is opened anew | python-samsung-mdc's example: power on, close the connection, wait 15 seconds. In tests the display answered again 11 to 13 seconds after power on. |
| Commands from HomeKit in those 15 seconds | An input is selected when they have passed (retried for about 20 seconds more if the display is still starting). Volume, mute and remote keys are refused at once and logged, as HomeKit would otherwise wait for them. Power off is sent. | |
| Power shown in HomeKit | The power set from HomeKit, until the display reports it: up to 60 seconds for on, 30 for off. Then what the display reports, with a warning in the log. | The plugin's own. In tests the display stopped answering for a while within the first 17 seconds of turning on or off. |
| Polling while turning on or off | Every 2 seconds (after the 15 seconds when turning on) | The plugin's own |
| Input change not replied to in time | The chosen input is shown while the plugin checks for up to 15 seconds that the display switches; then an error is logged and the actual input shown | The plugin's own. In tests an input change was not replied to within 5 seconds, though the display switched. |
| Changes shown before a poll confirms them | Input 10 seconds, volume and mute 5 seconds | The plugin's own |
| Between remote keys | No pause: each key is sent after the display replied to the previous one | python-samsung-mdc recommends pauses between remote keys in its scripts (3 seconds in its example). That suits scripted menu sequences, not the Remote in Control Center, which would become unusable. |
| Status poll | Every 10 seconds (`pollInterval`) | The plugin's own |
| Idle connection | Closed after 1 second, so other MDC clients can reach the display | The plugin's own; python-samsung-mdc keeps a connection for the commands of one run |

### Checking the connection

`mdc-cli.js` sends single commands with the plugin's own MDC client, to check a display's settings before or alongside the plugin:

```
node mdc-cli.js 0@172.16.3.40 status
node mdc-cli.js 0@172.16.3.40 info
node mdc-cli.js --pin 1234 0@172.16.3.40 power on
node mdc-cli.js 0@172.16.3.40 input HDMI2
node mdc-cli.js 0@172.16.3.40 volume 25
node mdc-cli.js --debug 0@172.16.3.40:1515 key MENU
```

The target is `DISPLAY_ID@HOST[:PORT]`, as for `samsung-mdc`. Commands: `status`, `info`, `power on|off`, `volume 0-100|up|down`, `mute on|off`, `input SOURCE`, `key KEY`. `--debug` shows the bytes sent and received.

### Files

- `index.js`: the platform; publishes a television accessory per configured display.
- `televisionAccessory.js`: the television, speaker and input services, polling, and HomeKit handlers.
- `MDC.js`: the MDC client (TCP, optional TLS with PIN, framing, commands).
- `mdc-cli.js`: command-line connection check.
- `homebridge-ui/`: the settings page (`public/`) and its server (`server.js`), which runs the read-only test.
- `config.schema.json`: the configuration schema, also the source list of the settings page.
