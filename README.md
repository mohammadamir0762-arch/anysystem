# AnySystem

A small, self-hosted remote desktop app (in the spirit of AnyDesk or TeamViewer) for personal use.
You can see and control a friend's computer, or your own, **after the person at that computer accepts**.
It works from any browser, including phones.

```
 Viewer (any browser)                      Host (the computer being controlled)
 ┌───────────────────┐   1. "connect to    ┌──────────────────────────────────┐
 │  web app          │      123 456 789"   │  AnySystem Agent (Electron)      │
 │  index.html       │ ──────┐     ┌────── │  shows ID + password             │
 └───────────────────┘       ▼     ▼       │  asks "Accept?" for every request│
          ▲              ┌─────────────┐   └──────────────────────────────────┘
          │              │  server/    │                  │
          │              │  signaling  │  2. relays WebRTC offer/answer only
          │              └─────────────┘                  │
          └───────── 3. screen video + mouse/keyboard ────┘
                        direct peer-to-peer (WebRTC, encrypted)
```

- **server/**: Node.js signaling server. It pairs devices by a 9-digit ID and serves the web app. Video and input never pass through it.
- **web/**: the web app.
  - `index.html` connects to a device.
  - `host.html` shares a screen. In a normal browser this is view only; inside the agent it allows full control.
- **agent/**: Electron desktop app for Windows, macOS and Linux. It streams the screen and applies remote mouse and keyboard input using [robotjs](https://github.com/jitsi/robotjs). Its **Control another device** box opens the web viewer in a separate window. That window can't capture the screen or send input to this computer.

## Features

- 9-digit device ID plus a random per-session password, with a host-side **Accept / Decline** prompt for every connection
- Works both ways from the desktop app, like AnyDesk: it shares this computer, and its **Control another device** box opens a window showing another computer or Android phone. The website does the same from any browser, with nothing installed.
- Live screen view (WebRTC, up to 30 fps), with connection stats: resolution, fps, latency, direct or relayed
- Mouse: move, click, right-click, drag, double-click (including macOS), scroll
- Keyboard: all keys and shortcuts. ⌘ and Ctrl are swapped automatically between Mac and Windows/Linux, so copy/paste feels native.
- "Type text" to paste longer text onto the remote machine
- Full screen with keyboard lock in Chrome/Edge, so shortcuts go to the remote side
- **Phones as the controller:** tap = click, drag = drag, long-press = right-click, two-finger drag = scroll, plus an on-screen keyboard
- The host can **switch control off** at any time (view only) or end the session
- Brute-force protection: 5 wrong passwords from one IP block it for 15 minutes
- View-only screen sharing straight from a browser tab, with nothing to install

## Quick start (one computer or home network)

You need [Node.js](https://nodejs.org) 18 or newer.

```bash
npm run setup        # installs server + agent dependencies
npm run server       # http://localhost:8080
npm run agent        # in a second terminal: opens the AnySystem Agent window
```

1. The agent window shows **Your ID** and **Password**.
2. Open <http://localhost:8080> in a browser, or `http://<this-computer's-LAN-IP>:8080` from a phone or another computer on the same Wi-Fi.
3. Enter the ID and password, then click **Connect**.
4. Click **Accept** in the agent window.

On macOS the agent needs two permissions, and shows buttons to open the right settings pages:

- **Screen Recording**, to share the screen
- **Accessibility**, to control the mouse and keyboard

After granting them, quit and restart the agent. While developing with `npm run agent`, macOS attributes these permissions to the app you launched it from (Terminal, VS Code, …), so grant them to that app.

## Using it over the internet (you and a friend in different places)

### 1. Put the server online with HTTPS

Browsers only allow screen sharing and some features on `https://` pages, so the server needs a public HTTPS address. Any of these work:

- **Quickest test, from your own computer:** run `npm run server`, then
  `cloudflared tunnel --url http://localhost:8080` ([Cloudflare quick tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/)).
  It prints an `https://….trycloudflare.com` address you can use right away.
- **Always-on, free: [Render](https://render.com).** This repo includes a [`render.yaml`](render.yaml) Blueprint.
  1. Push the repo to GitHub.
  2. In Render, choose **New → Blueprint** and pick the repo.
  3. You get `https://<name>.onrender.com`, with HTTPS and WebSockets included, and it redeploys on every push.

  Free instances sleep after about 15 minutes without traffic, so the first visit after that takes up to a minute while it wakes up.
- **Elsewhere:** any host that supports long-lived WebSockets works, e.g. Railway, Fly.io, or a VPS behind [Caddy](https://caddyserver.com).
  The start command is `node server/server.js` and the server listens on `PORT`.
  **Vercel and Netlify won't work for the server**: their serverless functions can't keep WebSocket connections open.

### 2. Point the agent at it

In the agent, open **Settings → Server address** and enter your server, e.g. `https://remote.example.com`. It's converted to `wss://remote.example.com/ws`.
Or launch the agent with `ANYSYSTEM_SERVER=wss://remote.example.com/ws`.

### 3. (Usually needed across networks) add a TURN relay

WebRTC tries a direct connection first. Some networks (mobile data, corporate or hotel Wi-Fi, CGNAT) block that, and the viewer then shows *"Couldn't connect to the device directly"*. A TURN server relays the encrypted traffic in that case. The relay can't read it: video and input stay end-to-end encrypted.

A relayed session uses roughly 0.5 GB per hour; direct connections use none. Pick one hosted relay; the server fetches the relay passwords from it and hands them to both devices for each connection. Your API key never leaves the server.

**Easiest, no card: Metered Open Relay.** 20 GB a month free, with a hard limit: when it's used up, relaying stops until the next month, and you're never charged.

1. Sign up at [dashboard.metered.ca/signup](https://dashboard.metered.ca/signup) and create an app.
2. In the dashboard, open **TURN Server**. Copy the credentials address shown in the code example. It looks like `https://<your-app>.metered.live/api/v1/turn/credentials?apiKey=<key>`.
3. Give it to the server as `METERED_TURN_URL`. On Render: your service → **Environment** → add it → **Save, rebuild and deploy**.

**Most free traffic: [ExpressTURN](https://www.expressturn.com/).** Its free plan includes 1,000 GB a month.

1. Sign up at expressturn.com and stay on the free plan.
2. The dashboard shows a TURN server address (like `relay1.expressturn.com:3478`), a username and a password.
3. On Render, add `TURN_URLS` (the address, exactly as shown), `TURN_USERNAME` and `TURN_CREDENTIAL`, then **Save, rebuild and deploy**. An address without `turn:` in front is used over both UDP and TCP.

**Also free: Cloudflare's TURN service.** The first 1,000 GB each month are free, but Cloudflare asks for a card, and traffic beyond that is billed.

1. Create a [Cloudflare](https://dash.cloudflare.com/sign-up) account.
2. Open **Realtime → TURN Server**, create a TURN key, and copy its **Token ID** and **API token**.
3. Set them as `CLOUDFLARE_TURN_KEY_ID` and `CLOUDFLARE_TURN_API_TOKEN`. The passwords the server hands out expire after 24 hours.

**Or your own relay:** run [coturn](https://github.com/coturn/coturn) on a VPS and start the server with:

```bash
TURN_URLS="turn:turn.example.com:3478,turns:turn.example.com:5349" \
TURN_SECRET="the static-auth-secret from coturn" \
npm run server
```

The viewer's toolbar shows `direct` or `relayed`, so you can see which path a session is using. To check the relay works, add `?relay=1` to the website address (e.g. `https://anysystem.onrender.com/?relay=1`) and connect. That session is forced through the relay and should show `relayed`.

## Giving the agent to a friend

To ship an agent that's already pointed at your server, copy `agent/config.example.json` to `agent/config.json` and put your server address in it. It's bundled into the installers.

Publish installers by pushing a version tag:

```bash
git tag v0.1.1 && git push origin v0.1.1
```

The GitHub Actions workflow then builds everything and attaches it to a GitHub Release:
- Windows: `AnySystem-Agent-Setup.exe`, plus `AnySystem-Agent-Portable.exe`, which needs no install
- macOS: `AnySystem-Agent-mac-arm64.dmg` (Apple chip) and `AnySystem-Agent-mac-x64.dmg` (Intel)
- Linux: `AnySystem-Agent-linux.AppImage`

The website's **Download** button links to the latest release and picks the right file for the visitor's computer. A new person just opens the website on the computer they want to share, clicks Download, and opens the app.

On a Mac, the website also shows a one-line installer that avoids macOS's "Apple could not verify…" block. It's served from your server at `/install-mac.sh`, and you can open that address in a browser to read the script first:

```bash
curl -fsSL https://anysystem.onrender.com/install-mac.sh | bash
```

It downloads the right `.dmg` for the Mac's chip, copies the app into Applications and opens it. Files that `curl` downloads aren't marked as coming from the internet, so macOS doesn't block the unsigned app. Run it again to update.

You can also start a build without publishing via **Actions → Build agent → Run workflow**; the files then appear under the run's Artifacts.

You can also build locally for your own OS with `npm --prefix agent run dist`.

The builds aren't code-signed, so on first launch:

- **Windows** shows SmartScreen: click *More info → Run anyway*.
- **macOS** says *"AnySystem Agent" Not Opened*: click **Done** (not *Move to Bin*), then go to *System Settings → Privacy & Security*, scroll down and click **Open Anyway**. (On macOS 15 and later, right-click → *Open* no longer skips this.) Or run this once in Terminal:
  `xattr -dr com.apple.quarantine "/Applications/AnySystem Agent.app"`

Your friend then:

1. Opens the agent. If you didn't bundle a `config.json`, they enter your server address under **Settings**.
2. Sends you the ID and password. The **Copy invite message** button puts both, plus a link, on the clipboard.
3. Clicks **Accept** when you connect.

## Phones and tablets

| | Works? |
|---|---|
| Control a computer **from** a phone (Android/iPhone browser) | ✅ Yes: touch gestures and an on-screen keyboard |
| Share a computer's screen view-only from a desktop browser | ✅ Yes: `host.html`, no install |
| View and control an **Android phone** | ✅ Yes: install the AnySystem Android app (~6 MB) |
| Control another device **from** the Android app | ✅ Yes: its **Control another device** box (or the website in any browser) |
| Control an **iPhone/iPad** | ❌ Apple doesn't allow any app to do this |

### Android app (`android/`)

A small native app: Kotlin, Android's built-in UI, WebRTC and OkHttp. It doesn't use AndroidX or other support libraries.
- **Screen sharing:** Android's `MediaProjection` (Android asks the phone's owner to confirm every session).
- **Taps, swipes and typing:** an `AccessibilityService` that the owner switches on once in Settings. Without it, sessions are view only.
- **Controlling other devices:** the app's **Control another device** box opens the website's viewer in a WebView, with the same touch gestures and keyboard. The page can only read the ID and password it was opened with, once.
- **Size:** the APK includes only the 64-bit ARM build (every phone from about 2017 on), so it's about 6 MB. Almost all of that is WebRTC.

When you control an Android phone from the website:
- Click or tap to tap.
- Drag to swipe.
- Right-click or long-press to long-press.
- Scroll to scroll.
- Use the ◁ ○ ▢ buttons for Back, Home and Recent apps.
- Typing goes into the focused text field.

Build it locally (JDK 17+, Android SDK, Gradle 8.10):

```bash
cd android && gradle assembleRelease   # -> app/build/outputs/apk/release/app-release.apk
```

To give the APK a stable signature, so phones can install updates over the old version, add two repository secrets:
- `ANDROID_KEYSTORE_BASE64`: a base64-encoded `.jks` file whose key alias is `anysystem`
- `ANDROID_KEYSTORE_PASSWORD`: its password

Without these secrets, each release is signed with a throwaway key, and people must uninstall the old version before installing a new one.

### iPhone/iPad

iOS doesn't let any app control the phone remotely; AnyDesk and TeamViewer can only *view* iPhones. To control your own iPhone from your own Mac, use Apple's built-in **iPhone Mirroring** app (macOS 15+ and iOS 18+).

## Security model

- **Consent every time.** The host page checks the password itself (the server never stores it) and always shows an Accept / Decline prompt. A wrong password is rejected without bothering the host.
- **Visible while active.** The agent shows a green "Sharing your screen with …" card and a running timer, and changes its window title (plus a dock badge on macOS). The owner can switch control off or end the session at any time. Closing the window ends the session; the agent never runs hidden.
- **Encrypted end to end.** Screen and input go peer-to-peer over WebRTC (DTLS-SRTP), and stay encrypted when relayed through TURN. The signaling server only sees IDs, the password check request and connection metadata. Use HTTPS (`wss://`) so the password can't be read on the wire.
- **Agent hardening.** The UI runs sandboxed with context isolation and has no Node.js access. It can only send validated input events to the native side, and only while a session is active.
- **Rate limits.** At most 10 connection attempts per minute per IP. After 5 wrong passwords, the IP is blocked for 15 minutes.

Only use this on devices you own, or with the clear permission of the person whose computer it is.

## Configuration

**Server** (environment variables):

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | HTTP(S) port |
| `HOST` | `0.0.0.0` | Listen address |
| `STUN_URLS` | Google STUN | Comma-separated STUN URLs, or `none` (LAN only) |
| `METERED_TURN_URL` | none | Metered Open Relay credentials address, including `?apiKey=…` (free, no card) |
| `CLOUDFLARE_TURN_KEY_ID`, `CLOUDFLARE_TURN_API_TOKEN` | none | Cloudflare TURN key: relay passwords that expire after 24 hours |
| `TURN_URLS` | none | Comma-separated `turn:` / `turns:` URLs (your own TURN server) |
| `TURN_SECRET` | none | coturn `static-auth-secret` (time-limited credentials) |
| `TURN_USERNAME`, `TURN_CREDENTIAL` | none | Static TURN credentials (if not using `TURN_SECRET`) |
| `TLS_CERT`, `TLS_KEY` | none | Serve HTTPS directly (paths to PEM files) |
| `RELEASE_BASE` | this repo's latest GitHub release | Where `/download/<file>` fetches the apps from. The website's Download buttons go through the server, because some networks block GitHub's download host. |
| `TRUST_PROXY` | off | Set to `1` behind a reverse proxy so rate limits use `X-Forwarded-For` |

**Agent:**

| Variable | Default | Purpose |
|---|---|---|
| `ANYSYSTEM_SERVER` | `ws://localhost:8080/ws` | Default server address. It overrides `agent/config.json`; the user can still change it in Settings. |

## Development

```bash
npm test            # server signaling tests + agent input tests
```

- `server/test/signaling.test.js` covers pairing, password rejection, relay isolation, session teardown, ID takeover between windows, rate limiting and path-traversal protection.
- `agent/test/input.test.js` checks how input events become robotjs calls on each OS, using a fake robotjs, so nothing actually moves.

If downloading Electron fails during `npm install` (some networks block GitHub release downloads), use a mirror. The download is still checked against Electron's official checksums:

```bash
ELECTRON_MIRROR="https://cdn.npmmirror.com/binaries/electron/" npm --prefix agent install
```

## Known limitations / ideas for next steps

- Shares the **primary monitor** only; no monitor switcher yet
- No clipboard sync or file transfer yet ("Type text" covers pasting text)
- No audio
- One viewer at a time per host
- No unattended access: someone must click Accept each time
- Holding a modifier while clicking (e.g. Shift+click) may not apply the modifier on macOS hosts
