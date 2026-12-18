# SignalRGB To OpenRGB Bridge

SignalRGB To OpenRGB Bridge exposes devices supported by [OpenRGB](https://openrgb.org/) as controllable SignalRGB devices—including **SignalRGB 2.5.86+**, where `@SignalRGB/tcp` is unavailable in the device script context.

It pairs two lightweight plugins over a local **2-way UDP relay** (`127.0.0.1:46748`):

- **`OpenRGBBridge.js`** (`v2.1.0`) — SignalRGB device/UI plugin that registers OpenRGB controllers, builds subdevices (including native OpenRGB Zone Editor segments), and streams canvas colors over UDP.
- **`OpenRGBRelay.js`** (`v0.7.0`) — Companion service plugin that owns the TCP connection to OpenRGB's SDK server (`127.0.0.1:6742`), negotiates protocol v4+/v5, forwards LED frames, and syncs live zone/segment metadata back over UDP.

## Features

- Works on **SignalRGB 2.5.86+** using the local UDP ↔ TCP relay architecture.
- **Automatic native OpenRGB segment sync** — Segments configured in OpenRGB's Zone Editor (protocol v4+) automatically become individual SignalRGB subdevices with accurate LED offsets. No hardcoded device names or manual split textboxes.
- Live layout updates when OpenRGB broadcasts `deviceListUpdated` (command `100`), plus a lightweight background re-sync every 30 seconds for OpenRGB versions that don't emit command `100` on segment edits.
- Multiple OpenRGB controllers, multi-zone devices, and 2D matrix zones supported simultaneously.
- Defensive empty-zone protection so a partial or malformed reply cannot wipe an active layout.
- Unique subdevice ID deduplication when multiple segments in a zone share the same name.
- OpenRGB SDK protocol support up to **v5** (compatible with OpenRGB `server v6+` through protocol negotiation).

## Requirements

- SignalRGB 2.5.86+ (or earlier versions with addon UDP/TCP support).
- [OpenRGB](https://openrgb.org/) installed and running with the **SDK Server** enabled (`127.0.0.1:6742` by default).

## Installation

1. Download **`OpenRGBBridge.js`**, **`OpenRGBBridge.qml`**, and **`OpenRGBRelay.js`** from this repository.
2. Copy all three files into your SignalRGB Plugins folder (`%USERPROFILE%\Documents\WhirlwindFX\Plugins\`, or your custom addon folder).
3. Restart SignalRGB.
4. In OpenRGB, go to **Settings → General Settings**, enable **Start Server**, and verify the **SDK Server** tab shows it running on `127.0.0.1:6742`.
5. In SignalRGB, confirm both **OpenRGB Bridge** and **OpenRGB Bridge Relay** are active under **Third Party Services**.

> **Tip:** Both `OpenRGBBridge.js` and `OpenRGBRelay.js` must be installed together on SignalRGB 2.5.86+. Without `OpenRGBRelay.js`, the bridge has no TCP access to reach OpenRGB.

## Using OpenRGB Zone Segments

1. Open your device in OpenRGB and open the **Zone Editor**.
2. Add or resize segments as needed and click **OK**.
3. Save your OpenRGB profile if you want the segments to persist across restarts.
4. In SignalRGB, `OpenRGBRelay.js` fetches the live zone and segment layout and sends it to `OpenRGBBridge.js` over UDP—each segment appears automatically as its own subdevice (`Zone - Segment`).

If OpenRGB emits `deviceListUpdated` after editing segments, SignalRGB rebuilds immediately; otherwise the 30-second background re-sync picks up the change without requiring a restart.

## Custom 2D Layouts (Optional)

For non-rectangular or custom-arranged LEDs (fans, rings, strips), you can also use the [OpenRGB Visual Map Plugin](https://openrgb.org/plugins.html) to register a mapped controller in OpenRGB, then select it in the bridge.

## Troubleshooting

### Check the right SignalRGB Console log

SignalRGB keeps separate logs for each plugin:

- **`OpenRGB Bridge Relay`** — TCP connection status, protocol negotiation (`Negotiated OpenRGB protocol v5 ...`), and parsed zones/segments (`Controller #0 (...): 3 zone(s) [...]`).
- **`OpenRGB Bridge`** — UDP socket binding (`46749–46948`), frame sending, and synced layout rebuilds (`Synced X zone(s) (Y total segment(s)) from OpenRGB relay ...`).

### Segments don't show up

- Confirm **OpenRGB Bridge Relay** shows version **`0.7.0`** (or `0.6-sync`+) and reports your zones with `(N seg)`.
- Confirm OpenRGB's SDK Server is online and running a build supporting protocol v4+ (required for segments).
- Wait up to 30 seconds after editing segments in OpenRGB, or restart SignalRGB to trigger an immediate sync.

### Devices appear but colors don't change

- Ensure no other RGB software is controlling the same device.
- Confirm the device supports **Direct / Custom** mode in OpenRGB.
- Check the **OpenRGB Bridge Relay** console for TCP errors.

## Development & Validation

Key files:

- `OpenRGBBridge.js` — Device plugin, subdevice/segment layout builder, UDP frame sender and metadata sync receiver.
- `OpenRGBRelay.js` — Companion TCP/UDP relay service with OpenRGB SDK protocol v4+/v5 parsing.
- `OpenRGBBridge.qml` — Settings interface.
- `tools/validate-openrgb-codec.cjs` — Binary packet encoder checks.
- `tools/validate-relay-sync.cjs` — End-to-end 2-way UDP/TCP sync regression tests (multi-mode payloads with colors, multiple controllers, matrix zones, duplicate segment names, empty-zone guard, chunked TCP streams, and live `CMD 100` updates).

Run validation tests with:

```bash
npm run validate
```

## Credits

Forked from [Fefedu973/SignalRGB-To-OpenRGB-Bridge](https://github.com/Fefedu973/SignalRGB-To-OpenRGB-Bridge), extended with SignalRGB 2.5.86+ UDP relay support and automatic native OpenRGB zone segment syncing.
