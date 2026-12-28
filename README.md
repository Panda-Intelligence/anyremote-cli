# @panda-ai/anyremote

<p align="center">
  <img src="https://anyremote.dev/anyremote-app-icon.svg" alt="AnyRemote" width="112" height="112" />
</p>

The AnyRemote CLI runs on a computer you want to control. It connects outward over WebSocket to AnyRemote and exposes bounded file, interactive terminal, desktop screenshot, and opt-in USB-serial tools through MCP.

## Learn more

- [AnyRemote](https://anyremote.dev) — product overview and quick start
- [Security](https://anyremote.dev/en/security) — how AnyRemote handles device access and data
- [AnyRemote vs Desktop Commander](https://anyremote.dev/en/compare/desktop-commander) — an honest comparison, including where each tool fits
- [ESP32 serial debugging with MCP](https://anyremote.dev/en/guides/esp32-serial-mcp) — read UART logs and reset a remote ESP32 board through MCP

## Requirements

Run the published CLI with Node.js `>=20.9.0`. USB-serial access requires Node.js (`npx` or `node`); Bun cannot open serial ports yet.

## Quick start

Run the published CLI with no subcommand to connect this computer to `https://anyremote.dev`:

```sh
# npm (recommended; supports USB-serial)
npx @panda-ai/anyremote@latest
# pnpm
pnpm dlx @panda-ai/anyremote@latest
# Yarn
yarn dlx @panda-ai/anyremote@latest
# Bun (files, terminal, and screenshots only; no USB-serial)
bunx @panda-ai/anyremote@latest
```

With no subcommand, the CLI runs `remote`. On first use it opens a browser so you can sign in or create an account, then approve the device. After approval it saves device credentials and keeps the local agent running until you press Ctrl+C or send SIGTERM. If it cannot open a browser, visit the URL printed in the terminal. Add `--no-browser` to skip the automatic browser launch. The CLI and app must use the same origin.

On later starts, `remote` automatically reuses the saved device ID and token when they belong to the selected origin. The server validates those credentials and their expiry window (default 30 days max lifetime, 14 days idle) before accepting the connection; the first connected output includes `resumed: true` when a saved identity is restored. Restarting the CLI or computer does not require browser approval while that authorization remains valid. When a saved device credential expires or is revoked before connecting, `remote` clears the invalid token and starts one browser approval flow automatically. This restores the authorized device connection; processes and serial sessions from an exited CLI are not restored. No browser authorization session or temporary enrollment token is saved.

Use `remote --reauth` to explicitly authorize again, for example when changing accounts. An active device on that origin keeps its ID and dashboard name while its token is rotated. If the device was revoked, deleted, or belongs to another account, enrollment registers a replacement after approval. For `remote`, an explicit `--base-url` wins; otherwise `ANYREMOTE_URL` is used, then production. A saved origin is not used to choose a new remote target. When the target differs from the saved origin, the CLI does not send old credentials and replaces the saved identity only after authorization succeeds. Use separate `ANYREMOTE_CONFIG_DIR` values to manage multiple origins at once.

If saved credentials are rejected before the first successful connection, `remote` clears the invalid token and asks for browser approval once. If that new authorization is rejected, the CLI stops. Revocation after a successful connection also clears the token and stops; it never restarts authorization automatically. The device ID stays in the config so a later approved enrollment can ask the server whether it remains reusable. `connect` uses saved credentials without ever starting authorization.

Both commands reconnect after a temporary network or server failure without asking for approval, clearing valid credentials, or replaying requests. While waiting for the server's hello reply, serial stream frames and results are held back (at most 256 entries or 1 MB; the oldest stream frames are dropped first and reported as `droppedWhileConnecting` on the connected line) and sent after the new connection epoch is known. A non-revocation policy close also reconnects. Press Ctrl+C, send SIGTERM, or revoke the device to disconnect. The CLI stops process tasks that it started when it exits. It does not install a background service or configure startup at login.

Run one CLI instance per device ID. Multiple MCP clients can share that connection. If you start another instance with the same ID, the newer connection takes over. The previous CLI exits, stops its managed processes, and closes its serial sessions. The saved credentials remain available for your next start.

## Device names

The CLI chooses a device name from the operating system. On macOS it reads ComputerName. On Linux it tries the pretty hostname. On Windows it uses the host name. If a lookup fails, the CLI falls back to the host name and then a platform default.

Pass `--name 'Work computer'` to choose a name. Names must contain 1 to 120 characters, cannot be blank, and cannot include control characters. Automatic names keep Unicode characters, remove control characters, and stay within the length limit. The `remote` and `pair` commands use the same rules.

Reauthorizing an existing device does not change its name, even when you pass a different `--name`. Rename it in the dashboard.

## CLI options and other commands

The CLI handles `--help`/`-h` and `--version`/`-v` before loading local
configuration or connecting to AnyRemote. The `version` command is also
available. Use `--agent-version <value>` to override the version reported by
this device agent; the older value-taking `--version <value>` form remains
supported.

When `bunx` resolves an installed CLI from its package cache, the CLI checks the
npm `latest` tag on every run. If a newer version exists, it launches that exact
version through Bunx. When the registry cannot be reached, it continues with the
cached CLI. The first run still depends on Bunx selecting a release that includes
this update check; use `@latest` to request the current tag explicitly. Bunx
can reuse a recent `latest` tag resolution for up to 24 hours, as described in
the [Bun auto-install cache documentation](https://bun.sh/docs/runtime/auto-install).

```sh
npx @panda-ai/anyremote@latest --version
npx @panda-ai/anyremote@latest --help
```

To connect to a preview, local app, or another AnyRemote origin, pass an explicit URL override:

```sh
npx @panda-ai/anyremote@latest --base-url https://your-anyremote-domain
```

The equivalent explicit subcommand remains available: `npx @panda-ai/anyremote@latest remote --base-url https://your-anyremote-domain`. Both `--base-url https://your-anyremote-domain` and `--base-url=https://your-anyremote-domain` are supported. For `remote`, URL selection uses `--base-url`, then `ANYREMOTE_URL`, then `https://anyremote.dev`; it does not use a saved origin. Other commands keep their saved-origin behavior where applicable.

Additional commands:

```sh
npx @panda-ai/anyremote@latest doctor
npx @panda-ai/anyremote@latest login --base-url https://your-anyremote-domain --email you@example.com --password 'your-password'
npx @panda-ai/anyremote@latest pair --base-url https://your-anyremote-domain --token "$ANYREMOTE_TOKEN" --wait
npx @panda-ai/anyremote@latest connect --base-url https://your-anyremote-domain --token "$ANYREMOTE_TOKEN"
npx @panda-ai/anyremote@latest logout --base-url https://your-anyremote-domain
npx @panda-ai/anyremote@latest revoke --base-url https://your-anyremote-domain
```

## Develop and test

Run these commands from the root of a standalone clone of this repository (using Bun `1.3.11`). They install the CLI and shared protocol contracts from its Bun workspace. When you work in the submodule inside the AnyRemote parent checkout, use the parent repository's workspace commands. Run the tarball command below from a standalone CLI clone.

```sh
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run test
bun run build
```

`bun run test` runs the CLI tests and the contract tests in `packages/contracts`. The build writes the CLI entry points to `dist/`.

To run the source version against a local AnyRemote app:

```sh
bun run src/bin.js --base-url http://localhost:5173
```

To create and install a package tarball, run:

```sh
bun pm pack --destination artifacts
bun install --global ./artifacts/panda-ai-anyremote-0.3.10.tgz
```

The CLI repository includes the shared protocol contracts and uses the MIT License. The parent AnyRemote repository pins its CLI version through a Git submodule.

`login` also reads `ANYREMOTE_EMAIL` and `ANYREMOTE_PASSWORD`. Commands that need an application origin use `--base-url`, saved configuration, `ANYREMOTE_URL`, or the production origin. The `pair`, `connect`, and account-management commands can also read `ANYREMOTE_TOKEN`. The CLI stores account sessions in the local config directory. Set `ANYREMOTE_CONFIG_DIR` to use a separate config directory. ChatGPT, Claude, and Gemini use their own OAuth flow when connecting to `/mcp`; they do not use the CLI account token.

A successful `login` to a different origin clears the previous origin's saved device identity; a failed login preserves it. The `logout` command ends the account session and keeps the device connection, including its ability to resume after restart. It clears saved account credentials, including a session that has already expired. It keeps the credentials when a network or server error prevents logout. The `revoke` command revokes the saved device and clears its local credentials; it can authenticate with an account session, `ANYREMOTE_TOKEN`, or the saved device's own `deviceToken` (for self-revocation after browser approval). The older `disconnect` command remains an alias for `revoke`. If no device is saved, `revoke` succeeds without making a request. The dashboard must approve a pairing code before `pair` can connect.

## Request logs

The CLI writes request time, request ID, tool name, status, total duration, executor duration, and serialized result size to stderr. Stdout remains available for command output.

## Process output

`process.start`, `process.read`, and `process.write` return bounded stdout/stderr with the process state and byte cursors. They accept `waitMs` from 0 to 10000 (default 1000) and `maxBytes` from 1 to 65536 (default 65536). The wait controls this response; it does not terminate the process. A short command can finish and return its output in one start call. A nonzero `exitCode` remains a successful tool result.

Start waits for exit or its budget. Read returns immediately when output or exit is already available, otherwise it waits for new output. Write queues stdin/eof once and waits for a response; `accepted` means queued, not processed by the program. Write defaults its cursor to the output end immediately before the input; pass `cursor` to include earlier unread output.

Use `nextCursor` for the next read. `outputStartCursor` identifies the earliest byte still buffered, and `truncated` reports output omitted from the page or evicted from the buffer. If a complete UTF-8 character cannot fit into a small page, the result keeps its process handle and reports the required `maxBytes` in `error`; read again at the same cursor with that larger page. An incomplete character in a running stream waits for more bytes and does not claim the page is too small. Reads are independent and do not consume shared output. Remote response waits are also bounded by the remaining request deadline. Worker process tools require CLI 0.2.6 or newer.

The process streams use Node's UTF-8 decoder before buffering. A character split across OS chunks enters the output cursor when complete, independently for stdout and stderr. Cursors count the UTF-8 bytes stored in that text buffer; invalid UTF-8 is normalized to Node's replacement characters.

## Screen capture

The `screen.capture` tool captures the primary desktop on the target computer. It returns a text summary and a PNG image in the same MCP response. The CLI scales and compresses the image to no more than 1 MiB. The Worker retains the result in the existing device request record for 60 seconds. The CLI does not upload the image to a third-party image host or include a temporary file path in the response or diagnostic log.

On macOS, allow the terminal app to record the screen the first time you use this tool. On Linux, install `grim`, `gnome-screenshot`, or `scrot`. On Windows, the CLI uses PowerShell to capture the primary display.

The tool returns a structured error if there is no desktop session, the operating system denies permission, or the image cannot be compressed below the size limit. An MCP client may support image blocks without displaying them in its interface. Check the behavior of your MCP client.

## Serial ports

Serial access is off by default. Start the CLI with `--serial-allow "<glob>[,<glob>...]"` on `remote` or `connect` to expose matching USB-serial ports. The flag replaces the saved list for that run and is saved to the config file; `--serial-allow ""` clears it. Only `*` and `?` are wildcards. A pattern matches the raw path or the resolved (`realpath`) path. On macOS, `/dev/cu.*` and `/dev/tty.*` are separate device nodes; allow the `cu` form. On Windows use `COM3` or `COM*`.

```bash
anyremote serial ports                 # list local ports and mark the allowed ones
anyremote remote --serial-allow "/dev/cu.usbserial-*,/dev/ttyACM?"
```

`serial.ports`, `serial.open`, `serial.read`, `serial.write`, `serial.transact`, `serial.control`, `serial.close`, and `serial.sessions` need CLI 0.3.0. Each port has one holder at a time (`SERIAL_PORT_BUSY` otherwise). Received bytes are kept in a per-session ring buffer (64 KiB to 4 MiB); read it by byte cursor, like process output. Reads and writes are limited to 64 KiB, waits to 10 s, and a session closes after an idle timeout (default 10 minutes) or when the device is unplugged (`SERIAL_PORT_LOST`). Stream mode batches received bytes (16 KiB or `--stream-coalesce-ms`, 2 to 50, default 10) and honours a 256 KiB credit window.

### Attach a remote serial port locally (Pro plan)

Cross-machine remote serial forwarding (`serial attach`) requires the Pro plan (chat `serial.*` tools remain available on Free). Run `anyremote remote` once on the machine that should use the port (machine A), then:

```bash
anyremote serial attach --device <id|name> --path /dev/cu.usbserial-1420 [--baud 115200] \
  [--rfc2217-port 4000] [--raw-port 0] [--pty ~/.anyremote/tty/esp32]
esptool --port rfc2217://127.0.0.1:4000 chip_id
```

The command prints a local `rfc2217://`, a raw `socket://` and an optional PTY (needs `socat`; fixed parameters, baud and DTR/RTS changes made through the PTY are not forwarded). Listeners bind to `127.0.0.1` only and accept one RFC2217 client at a time. Device ids always work for `--device`; names need a saved `anyremote login`. The first DTR/RTS change opens a 250 ms window (`--control-coalesce-ms`, 0 to 1000; 0 sends every change immediately); all changes inside it are sent together as one timed sequence, so esptool reset sequences keep their timing on the device. An isolated change therefore takes effect about 250 ms later. The status line shows received and sent bytes, `bytesLost` (explicit, never silent) and a round-trip estimate to the relay. After a dropped connection the command resumes by itself for about 15 s; `--session <id>` resumes by hand. Ctrl-C closes the session and frees the port. Opening a stream counts as one metered call and one concurrent serial session of your plan.

Serial access requires the Node runtime (`npx @panda-ai/anyremote@latest remote --serial-allow ...` or `node dist/bin.js`). Under `bunx` (Bun) the CLI prints a warning, does not advertise the `serial` capability, and serial tools return a configuration error, because Bun cannot open serial ports yet. The CLI lazily loads the bundled native `serialport` dependency only when serial access is enabled. If it cannot load, serial tools report a configuration error and the device does not advertise the `serial` capability. The request log never records serial data, device paths, or arguments; closing a session writes one counters line (bytes received, sent, lost, duration) with the path redacted. Changing data bits, parity, or stop bits on an open port is not supported; close and reopen the session.