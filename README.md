# Remote Desk (prototype)

Original, MIT-style AnyDesk/RustDesk-like remote desktop. No code copied from RustDesk.

```
                 signaling only (SDP/ICE, wss)
 Browser viewer <----------------------------> server (ID, auth, ICE config)
      ^                                              ^
      |   H.264 video (SRTP)  +  input (DTLS data    |
      |   channels), peer-to-peer or via TURN        v
      +<-------------------------------------> host agent (macOS)
                                         macOS:   Swift helper, ScreenCaptureKit -> VideoToolbox H.264
                                         Windows: ffmpeg (ddagrab -> NVENC/QSV/AMF/x264) + SendInput
```

## Run on macOS (3 terminals)

```bash
npm install
npm run build:helper        # once, compiles host/helper.swift
npm run server              # terminal 1  -> http://localhost:8080
npm run host                # terminal 2  -> prints ID + password
```
Open http://localhost:8080 in a browser (same or another machine), enter the ID + password,
then press `y` in the host terminal to allow the connection.

macOS permissions for the **terminal app** running the host:
System Settings > Privacy & Security > **Screen Recording** and **Accessibility**.

`npm test` runs unit tests plus end-to-end checks (WebRTC negotiation, H.264 RTP, input path)
for both host backends.

## Run on Windows 10/11 (host)

Pure Node, no compiler needed. One-time setup (PowerShell):

```powershell
winget install OpenJS.NodeJS.LTS
winget install Gyan.FFmpeg          # needs ffmpeg >= 6.0 for ddagrab; older ones fall back to gdigrab
# reopen the terminal, then in the project folder:
npm install
npm run host                        # prints ID + password; add --server wss://your-server/ws for a remote server
```
- Capture: DXGI Desktop Duplication (`ddagrab`, GPU) of monitor 0 (`RD_MONITOR=1` for another one;
  `RD_CAPTURE=gdigrab` forces the older GDI capture).
- Encoder: probed at start in this order: NVIDIA NVENC, Intel QuickSync, AMD AMF, then x264 software.
  The log line `[win] encoder: ...` shows which one is used. Override with `RD_ENCODER=libx264`.
- Input: user32 `SendInput` through `koffi` (scancodes, so any keyboard layout works); keys held when
  the session ends are released automatically.
- **Windows limits**: it cannot type into UAC prompts, the lock screen or Ctrl+Alt+Del, and it cannot
  control windows of elevated (admin) apps unless the host itself runs as administrator. A Windows
  service is the proper fix (roadmap).
- Bitrate adaptation restarts ffmpeg (at most every 8 s, only for >35% changes), so you may see a
  brief hiccup when the network changes a lot; macOS changes it live.

### First test on a real Windows PC (do this first)
1. Copy `remote-desk-windows.zip` to the PC and unzip it.
2. Double-click **`windows-test.bat`** (or run `npm install`, `npm run test:unit`, `npm run win:check`).
   It checks Node, ffmpeg, DXGI capture, each H.264 encoder (x264, NVENC, QuickSync, AMF) through the
   real host code, and a harmless Win32 `SendInput` call. Keep moving the mouse while it runs.
3. Everything shows PASS (SKIP for GPU encoders you don't have is normal) -> go to step 4.
   If anything shows FAIL, send `win-check-report.txt`.
4. Real session, server on the Mac, host on Windows (same Wi-Fi/LAN):
   - Mac: `npm run server` and find the Mac IP with `ipconfig getifaddr en0`
   - Windows: `npm run host -- --server ws://<MAC-IP>:8080/ws`, press `y` when asked
   - Mac browser: open `http://localhost:8080`, enter the ID + password shown on Windows.
   Or run everything on the Windows PC: `npm run server`, `npm run host`, open `http://localhost:8080`.
   (Windows Defender Firewall may ask to allow Node.js on private networks: allow it.)

### Windows status
Unit-tested on macOS: H.264 stream splitting, Win32 `INPUT` struct sizes (40/32/24 bytes), mouse/key/scroll
translation. End-to-end tested on macOS with a **fake ffmpeg**: spawn, framing, WebRTC, validation.
**Not yet run on a real Windows PC**: real ffmpeg capture/encoder options, `SendInput` calls, and the
GPU encoder flags. Treat the first run as a test and report the `[win]` log lines if something fails.

## What exists
- **WebRTC**: video as an H.264 RTP track (NACK retransmits, sender reports), three data channels:
  `ctl` (reliable: clicks/keys/chat/clipboard/sysinfo/actions), `move` (unordered, no retransmit: mouse moves),
  and `files` (reliable: remote file manager & chunked upload/download)
- **H.264**: VideoToolbox hardware encoder (macOS) / ffmpeg NVENC/QSV/AMF/x264 (Windows), Constrained Baseline,
  no B-frames, real-time, 2s keyframe interval, idle screen sends no frames
- **Congestion control & quality presets**: Auto (AIMD 0.5-4 Mbps), Best (8 Mbps), Balanced (3.5 Mbps), Data Saver (1.2 Mbps)
- **Multi-monitor switching**: list and switch displays live on macOS and Windows
- **File Manager & Two-way File Transfer**: browse, create folder, delete, upload, and download safely within `--file-root` (default home directory)
- **Two-way Clipboard Sync**: encrypted text sync over the WebRTC data channel (`pbpaste`/`pbcopy` on macOS, PowerShell on Windows)
- **Session Chat**: real-time two-way text chat in the viewer drawer and host console (`/chat <msg>`)
- **Whiteboard / Annotation Mode**: draw highlights/arrows over the remote screen with color palette
- **Session Recording & Screenshot**: record live sessions to `.webm` (`MediaRecorder`) and capture PNG screenshots locally
- **Address Book & Recent Sessions**: saved desks with friendly names, search, favorites, notes, and quick reconnect
- **Aliases (`alias@ad`) & Unattended Access**: register a friendly alias (`--alias office-mac`), save a scrypt-hashed permanent password (`--set-unattended <secret>`), and enable unattended login (`--unattended`)
- **Granular Permissions**: control `input`, `clipboard`, `files`, `chat`, `sysinfo`, `lockScreen` via CLI flags (`--view-only`, `--no-files`, `--no-clipboard`) or live in host console (`/perm input off`)
- **Special Actions**: View-Only toggle, Fit / 1:1 / Fullscreen, Refresh Keyframe, Release Stuck Keys, Lock Remote Screen, System Info & live WebRTC stats (RTT, FPS, bitrate, loss, route)
- **Security**: salted password hashing, timing-safe compare, per-IP and per-ID lockout, path-traversal protection, generic auth errors, `X-Frame-Options: DENY`

## Host CLI flags
```bash
node host/host.js \
  --server ws://localhost:8080/ws \
  --alias office-mac \
  --password <session-pw> \
  --unattended \
  --file-root ~/Documents \
  --view-only --no-files --no-clipboard

# Save a permanent unattended password (scrypt hashed in ~/.remote-desk-host.json):
node host/host.js --set-unattended <your-secret-password>
```
During an active session, the host terminal accepts:
- `/chat <message>` — send a chat message to the viewer
- `/perm <input|clipboard|files|chat|sysinfo|lockScreen> <on|off>` — toggle a permission live
- `/end` — disconnect the viewer

## Behind strict NAT: TURN
```bash
# server env
TURN_URL=turn:turn.example.com:3478  TURN_SECRET=<coturn static-auth-secret>  npm run server
```
coturn needs `use-auth-secret`, `static-auth-secret=<same secret>`, `realm=...`. Without TURN,
two peers behind symmetric NATs cannot connect (the viewer shows an explicit error).
Set `STUN_URLS=` (empty) to disable external STUN for LAN-only use.

## Desktop App (macOS `.dmg` & Windows `.exe`)
This repo includes an Electron desktop wrapper ([desktop/main.js](desktop/main.js)) with:
- System tray icon (ID, status, Copy ID, Start/Stop Host, Quit)
- "This Desk" host control card inside the app window (ID, alias, session password, unattended password, server URL)
- Native OS incoming-connection Accept / Decline popup dialog

```bash
npm install
npm run desktop        # launch the desktop app directly
npm run dist:mac       # build macOS .dmg installer (into dist/)
npm run dist:win       # build Windows .exe installer (into dist/)
```

## Production Deploy on AWS Lightsail (Ubuntu 24.04)
Open firewall ports in Lightsail: `80` TCP, `443` TCP, `3478` TCP/UDP, `49152-65535` UDP.
```bash
git clone https://github.com/kumaranujranchi/synergyshare.git
cd synergyshare
DOMAIN=desk.yourdomain.com PUBLIC_IP=<LIGHTSAIL_STATIC_IP> sudo bash deploy/setup-lightsail.sh
```
This installs and starts Node.js 20, `server/server.js` (systemd service), **Caddy** (automatic HTTPS + `wss://`), and **coturn** (TURN relay).

Docker option: `docker compose -f deploy/docker-compose.yml up -d --build`.

## Known limits / roadmap (OS-level)
1. Linux host backend (PipeWire + VAAPI)
2. Windows SYSTEM service (required for UAC prompts, lock screen, and real `Ctrl+Alt+Del`)
3. Two-way audio streaming (macOS requires a virtual audio loopback driver)
4. Code signing / notarization for macOS `.dmg` and Windows `.exe` builds
