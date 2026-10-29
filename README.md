# Rex Pocket

An unofficial, personal Android client for Superlogical Rex. It connects directly to your Rex server over Tailscale, using the real Rex control and terminal-data WebSocket protocols. No SSH bridge or web gateway is needed.

## Features

- Direct Rex protocol access over private Tailscale MagicDNS HTTPS.
- Session, tab, and pane navigation, plus remote shell creation.
- Ghostty-backed terminal snapshot restoration and live output, including full-screen editors.
- Touch keyboard shortcuts, selection, clipboard controls, and hardware keyboard input.
- Cover-screen and unfolded layouts, explicit pane ownership, and reconnect without input replay.

**Status:** experimental personal client. Live browser-to-Rex workflows and APK installation have been exercised; Android rendering and physical Pixel operation are not yet verified. See [Verification](#verification) before relying on it for daily work.

## Install and connect

1. Connect the phone to Tailscale with MagicDNS enabled. Do not exclude Rex Pocket from the VPN.
2. Download [the signed APK](https://codex-lb.tail497567.ts.net:10000/rex-pocket.apk) while connected to Tailscale, or copy `dist/rex-pocket.apk` to the phone. Android may ask you to allow your browser or file manager to install it.
3. Open **Rex Pocket** and connect. This build prefills:

   ```text
   https://codex-lb.tail497567.ts.net:9443
   ```

The VM already serves Rex privately at that address. Its existing Rex listener and Tailscale Serve routes are not changed by the app. Anyone your tailnet ACLs allow to that Rex endpoint can run programs as the server's account; restrict those ACLs accordingly. Never expose it with Tailscale Funnel or an anonymous public listener.

HTTPS certificates are checked against Android's system trust store. You can also enter an explicit `http://HOST.ts.net:PORT` for Rex's direct tailnet listener, but the native app allows that only while a VPN is active. Bare addresses default to HTTPS; use the full MagicDNS name for certificate validation.

## Use

- Browse sessions in the sidebar (hamburger on the cover screen), tabs across the top, and panes above the key bar.
- **＋** creates a session; **＋ Tab** and **Split** start shells on the host. The optional working directory is a path on the host, not the phone.
- The selected pane fills the terminal area. Unfolding reveals the persistent session sidebar; the app resizes the selected terminal and retains its connection.
- **Take control** claims a pane and sizes it for your screen. Another client's owned pane initially opens view-only. **Release control** gives up ownership.
- **Keyboard** opens the phone keyboard. Esc, Ctrl/Alt latches, Tab, arrows, navigation keys, and interrupt are provided in the key bar. Hardware keyboards also work.
- Touch-scroll through history; long-press and drag to select, then **Copy**. **Paste** asks for confirmation because clipboard newlines can execute commands.
- Connections recover with a fresh authoritative screen. Input and mutations are never automatically replayed after a lost connection. A timed-out command may have run: inspect before retrying.
- Backgrounding disconnects the mobile client; your shells and editors continue on the Rex host. Returning reattaches. **Reconnect pane** fetches a fresh terminal snapshot without restarting its program.

## Compatibility

- Android 9 (API 28) or newer; target API 36. Java/Dex plus architecture-independent WebAssembly, with no bundled native `.so` libraries.
- Rex control API revision **7**, `rex.control.v1` and `rex.data.terminal.v1`.
- Full screen and scrollback restoration uses the **official Ghostty snapshot decoder**, not capture polling. The bundled Ghostty commit is `f54340ad77814fe319d136e5e915d6a48de8dd23`, matching the Rex version used for verification (`0.0.1793131181-gdd9a20`). Ghostty does not guarantee cross-version snapshot compatibility; update the engine/WASM pin when the server changes its snapshot format.
- Terminal blocks only. This is not a replacement for Rex's non-terminal blocks, Lua client actions, or its entire desktop UI. One selected pane is rendered at a time.
- Requires an up-to-date Android System WebView. The app uses bundled HTML/JavaScript/WASM only; remote pages cannot access its native bridge. No app accounts or app telemetry.

## Build

On Linux x86-64, with curl, unzip, tar, and ordinary Unix tools:

```sh
bash scripts/build-apk.sh
```

This downloads checksum-pinned Temurin JDK 21, Android command-line tools, SDK 36/build tools 36.0.0, and Gradle 8.14.3. SDK/toolchain/Gradle caches live under `~/.cache/rex-pocket`, not the repo. On this VM the home directory is on the data volume. Override `REX_POCKET_TOOLCHAIN_DIR` if needed.

Outputs:

- `dist/rex-pocket.apk` — signed, non-debuggable release APK
- `dist/rex-pocket.apk.sha256` — download checksum

The personal release key and password are generated once in `~/.config/rex-pocket/signing` (or `REX_POCKET_SIGNING_DIR`), outside the repo. **Back up that directory privately.** Updates need the same signing key. Never commit or publish it. Increment `versionCode` in `app/build.gradle` for subsequent releases.

The UI is plain ES modules under `web/`, copied into the APK without an npm build. The vendored WASM is required; its upstream license is in `web/vendor/ghostty-vt.LICENSE.txt`. To rebuild it from the pinned upstream source with checksum-pinned Zig:

```sh
bash scripts/build-ghostty-wasm.sh --check
```

## Project layout

| Path | Purpose |
| --- | --- |
| `app/` | Android activity, bundled-asset WebView, and bounded native WebSocket bridge |
| `web/` | UI, Rex control/data client, and Ghostty terminal renderer |
| `web/vendor/` | Pinned Ghostty WASM and upstream license |
| `scripts/` | Toolchain bootstrap, signed APK build, WASM rebuild, and local smoke harness |
| `gradle/` | Checksum-pinned Gradle wrapper |

Signing credentials and build artifacts are deliberately excluded from Git. This is an unofficial client, not affiliated with or supported by Superlogical or Ghostty. The vendored Ghostty license applies to its upstream component; no project-wide license is currently granted.

## Local integration harness

```sh
bun scripts/dev.mjs
```

Open `http://127.0.0.1:4189` and enter that same address in the connection dialog. The loopback-only, same-origin WebSocket proxy speaks to your personal Rex Unix socket. Override `REX_SOCKET` or `PORT` if needed. It grants local shell access: keep it loopback-only and stop it after testing. It is not used by the APK.

## Verification

Observed against the actual VM: direct MagicDNS HTTPS control connection, binary data handshake, remote command execution, restored screen/scrollback, browser keyboard input, folded/unfolded layouts, an interactive Vim alternate screen, reattaching to the running editor, creating tabs and splits, and automatic recovery after dropping the smoke proxy. The signed release APK built successfully; its private HTTPS download matched the local checksum. An API 35 emulator accepted installation, but its System UI and WebView renderer crashed during launch. A lean API 36 emulator did not finish booting within the validation window. This VM has no `/dev/kvm`; Android rendering, device IME, and Tailscale connectivity from the physical Pixel remain unverified. Browser checks are not a substitute for those device checks.
