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

1. Turn the display **on**.
2. In the plugin's settings, enter its address and display ID, and press **Test and configure**. It should show the model and current input, and fill in the model under **Advanced**. If it shows an error in red, follow what it says and try again.
3. Set its inputs, as MDC cannot list the ones it has.
4. Save, and restart Homebridge.
5. [Add the display to the Home app](#adding-the-display-to-the-home-app).
6. Check that it turns on again: turn it off from the Home app, wait a minute, and turn it on. If it stays off, or shows **No Response** after a while, turn on the display's **Network Standby** setting, so it answers over the network while it is off.

### Configuration

Configure the plugin in the Homebridge Config UI. Its settings page has a card per display, with:

- **Name**, **IP address or hostname**, **Display ID** and **Secured Protocol PIN**.
- **Test and configure**, which reads the display's status, model, serial number and software version, and shows them or the error. It then sets the model to what the display reports and the inputs to HDMI 1 and HDMI 2, **replacing your own changes to them**: use it for the first setup, or to start again. If the test fails, nothing is replaced. It never turns the display on or changes it. The page also tests each display when it opens; that only fills in an empty model.
- **Inputs**: a name and a source each, in the order HomeKit shows them. After a test, an input the display is on that is not listed yet can be added with one click.
- **Advanced**: model, port, poll interval, response timeout, and how long the display may go without answering before HomeKit shows No Response.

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
| `model` | as reported | Model shown in HomeKit. Set by **Test and configure**. |
| `pollInterval` | `10` | Seconds between status polls (2–300). |
| `timeout` | `5` | Seconds to wait for the display to connect or respond. |
| `noResponseAfter` | `30` | Seconds the display may not answer before HomeKit shows it as No Response (0–300; 0: at the first status poll it does not answer). |

Sources use the names python-samsung-mdc uses: `HDMI1`–`HDMI4`, `DISPLAY_PORT_1`–`DISPLAY_PORT_3`, `DVI`, `PC`, `HD_BASE_T`, `MAGIC_INFO`, `MEDIA_MAGIC_INFO_S`, `URL_LAUNCHER`, `WEB_BROWSER`, `WIDI_SCREEN_MIRRORING`, `INTERNAL_USB`, `PLUG_IN_MODE`, `OCM`, `IWB`, `REMOTE_WORKSPACE`, `TV_DTV`, `COMPONENT`, `AV`, `AV2`, `S_VIDEO`, `SCART1`, `BNC`. Which ones a display has depends on its model; MDC cannot list them, so only configure the ones it has. A source the display refuses is logged as an error. The platform's `name` is used as the log prefix.

### Adding the display to the Home app

HomeKit shows only one television per bridge, so each display is published as a separate accessory and not through the bridge. After restarting Homebridge, add it in the Home app with **Add Accessory** → **More options…**, and enter the Homebridge bridge's setup code (also shown in the log). Do this once per display.

The accessory's identity is its host, port and display ID: changing one of these makes it a new accessory, which has to be added again.

### Accessories and controls

- **Power** (Active) sends MDC power on or off. HomeKit keeps showing the power set from HomeKit until the display reports it, as a display turning on or off can keep reporting its old state, or not answer at all, for several seconds. After power on, the plugin waits 15 seconds before it sends anything else; see [Timing](#timing).
- **Inputs** are shown in the order configured. The display replies to an input change only once it has switched, which takes several seconds, so HomeKit is answered at once and shows the chosen input; the display's reply, or a poll if it does not reply in time, confirms it. If the display refuses the input or cannot be reached, the error is logged and HomeKit shows the actual input again. Choosing an input of a display that is off turns it on first, then selects the input once the display has settled, retrying while it is still starting. The PC variants of HDMI sources, which the display reports for some content, are shown as their HDMI input; DVI video as DVI. An input the display reports that is not configured is logged, and HomeKit keeps showing the last configured one.
- **Names and visibility** of the television and its inputs set in the Home app, and the display's model and serial number, are kept across restarts, in `samsung-mdc/` in the Homebridge storage folder.
- **Speaker**: volume (0–100) and mute. The Home app does not show volume; it is used by the Remote's volume buttons (one step up or down per press), Siri and automations. Displays without audio report none, and are not updated. A display that is off reports itself muted, so mute is only updated while it is on.
- **Remote** keys are sent as MDC virtual remote keys: arrows, Select (Enter), Back (Return), Exit, Info, Rewind and Fast forward. MDC has separate Play and Pause keys, so Play/Pause alternates between them. Keys are sent one at a time, each after the display has replied to the previous one.
- **View TV Settings** in the Home app opens the display's menu.

The plugin polls the display's status (power, volume, mute and input in one MDC command) every `pollInterval` seconds, and soon after each change from HomeKit. Its connection is closed between commands, so other MDC clients (such as MagicInfo or `samsung-mdc`) can reach the display. A display that does not answer is shown as it was, and polled every 2 seconds, until it has not answered for `noResponseAfter` seconds (30 by default); then HomeKit shows it as **No Response**, the next time the Home app reads it. With Network Standby on, a display that is off still answers, so a display that does not answer is not shown as off: on Wi-Fi, gaps of a few seconds up to about 25 were seen several times a day. Any answer, to a poll or to a command, shows it again as it is. The log notes each gap and how long it lasted, outside turning on or off, when gaps are expected.

### Timing

The plugin follows python-samsung-mdc's timings, and the display's own timings as measured on a QM49H (software T-KTMLAKUC-2080.2) with the plugin's MDC client from a Mac on the same network:

| Measured | Time |
|---|---|
| Status read (including connecting) | 35–49 ms while off; 22–262 ms, median 71 ms, while on |
| Power on: reply | 18 ms |
| Power on: until the display reports on | 13.1 s. It did not reply, then refused connections, for most of that time. |
| Power off: reply | 19 ms |
| Power off: until the display reports off | 14.0 s. It still reported on just after, then did not answer from about 4 to 14 s. |
| Input change: reply | 4.0–4.8 s (4 changes, including back to back). The display replies once it has switched: a status read straight after reports the new input. |
| Mute, unmute: reply | 457 ms, 102 ms |

The plugin's timings, and their basis:

| | Plugin | Basis |
|---|---|---|
| Connect, and each reply | 5 seconds (`timeout`) | python-samsung-mdc's default timeout |
| Reply to an input change | 10 seconds (or `timeout`, if longer). HomeKit is answered at once; see [Inputs](#accessories-and-controls). | About twice the measured 4.0–4.8 s, which is close to 5 seconds |
| Input not replied to in time | Shown while polls check that the display switches, until 20 seconds after it was sent; then an error is logged and the actual input shown | The plugin's own |
| After power on | Nothing is sent for 15 seconds, then the connection is opened anew | python-samsung-mdc's example: power on, close the connection, wait 15 seconds. Measured: the display reports on after 13.1 s. |
| Commands from HomeKit in those 15 seconds | An input is selected when they have passed (retried for about 20 seconds more if the display is still starting). Volume, mute and remote keys are refused at once and logged, as HomeKit would otherwise wait for them. Power off is shown at once, and sent when they have passed (retried for up to a minute). | |
| Power shown in HomeKit | The power set from HomeKit, until the display reports it: up to 60 seconds for on, 30 for off. Then what the display reports, with a warning in the log. | The plugin's own: over four times the measured 13.1 s, and twice the measured 14.0 s |
| Polling while turning on or off, or confirming an input | Every 2 seconds (after the 15 seconds when turning on) | The plugin's own |
| Changes shown before a poll confirms them | Input 10 seconds after the reply, volume and mute 5 seconds | The plugin's own |
| Between remote keys | No pause: each key is sent after the display replied to the previous one | python-samsung-mdc recommends pauses between remote keys in its scripts (3 seconds in its example). That suits scripted menu sequences, not the Remote in Control Center, which would become unusable. |
| Status poll | Every 10 seconds (`pollInterval`); every 2 seconds while the display does not answer, until it is shown as No Response | The plugin's own |
| Not answering | Shown as it was for 30 seconds (`noResponseAfter`), then No Response | The plugin's own. On Wi-Fi, the display did not answer for a few seconds up to about 25, several times a day. The LG webOS plugin (`homebridge-lgwebos-tv`) waits 15 to 20 seconds without an answer before it shows a TV as off. |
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
- `StoredSettings.js`: what is kept per display in the Homebridge storage folder.
- `mdc-cli.js`: command-line connection check.
- `homebridge-ui/`: the settings page (`public/`) and its server (`server.js`), which runs the read-only test.
- `config.schema.json`: the configuration schema, also the source list of the settings page.
