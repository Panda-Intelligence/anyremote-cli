#!/usr/bin/env node
import { realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { DeviceAgent } from "./agent.js";
import { ApiClient } from "./client.js";
import { loadConfig, resolveSerialAllow, saveConfig } from "./config.js";
import { resolveDeviceName } from "./device-name.js";
import { createLocalToolExecutor } from "./local-tools.js";
import { detectPlatform } from "./platform.js";
import { applicationOrigin, enrollRemoteDevice } from "./remote.js";
import {
  createRequestLogger,
  createSerialSessionLogger,
} from "./request-log.js";
import { runSerialAttach } from "./serial/attach.js";
import {
  createSerialBinding,
  detectSerialRuntime,
  SERIAL_BUN_UNSUPPORTED_MESSAGE,
} from "./serial/binding.js";
import { SerialSessionManager } from "./serial/sessions.js";
import { updateBunxCliIfNeeded } from "./update.js";
import { CLI_PACKAGE_NAME, CLI_VERSION } from "./version.js";

const DEFAULT_BASE_URL = "https://anyremote.dev";

function parseFlags(values) {
  const flags = {};
  const positional = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === "-h" || value === "-v") {
      flags[value === "-h" ? "help" : "version"] = true;
      continue;
    }
    if (!value.startsWith("--")) {
      positional.push(value);
      continue;
    }
    const equalsIndex = value.indexOf("=");
    const hasInlineValue = equalsIndex !== -1;
    const key = value
      .slice(2, hasInlineValue ? equalsIndex : undefined)
      .replaceAll("-", "_");
    if (hasInlineValue) {
      flags[key] = value.slice(equalsIndex + 1);
      continue;
    }
    const next = values[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      index += 1;
    } else flags[key] = true;
  }
  return { flags, positional };
}

export function resolveBaseUrl({ command, explicit, saved, environment } = {}) {
  const savedOverride = command === "remote" ? undefined : saved;
  return explicit || savedOverride || environment || DEFAULT_BASE_URL;
}

function print(value) {
  process.stdout.write(
    `${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n`,
  );
}

function publicConfig(config) {
  return {
    baseUrl: config.baseUrl,
    device: config.device,
    hasAccessToken: Boolean(config.accessToken),
    hasSession: Boolean(config.sessionCookie),
    serialAllowCount: Array.isArray(config.serialAllow)
      ? config.serialAllow.length
      : 0,
  };
}

function hasHttpStatus(error, status) {
  return error?.details?.status === status;
}

function clearConfigFields(config, fields) {
  const next = { ...config };
  for (const field of fields) next[field] = undefined;
  return next;
}

function savedApplicationOrigin(baseUrl) {
  try {
    return applicationOrigin(baseUrl);
  } catch {
    return undefined;
  }
}

function hasDeviceCredentials(config) {
  return (
    typeof config.device?.id === "string" &&
    config.device.id.trim().length > 0 &&
    typeof config.deviceToken === "string" &&
    config.deviceToken.trim().length > 0
  );
}

function help() {
  print(
    [
      "Quick connect: anyremote [--base-url <application-origin>] [--name <computer>] [--no-browser] [--reauth]",
      "",
      "AnyRemote CLI",
      "",
      "Usage: anyremote [<command>] [options]",
      "",
      "With no command, AnyRemote resumes or authorizes this computer on https://anyremote.dev.",
      "Remote uses --base-url, ANYREMOTE_URL, then production; matching saved device credentials are reused.",
      "Other commands reuse the saved origin where applicable. Use ANYREMOTE_CONFIG_DIR for another configuration.",
      "",
      "Commands:",
      "  remote                     Resume or authorize and connect this computer",
      "  pair                       Create a pairing request",
      "  login                      Save an AnyRemote login session",
      "  logout                     End the saved account session",
      "  connect                    Keep this computer connected",
      "  status                     Show saved connection status",
      "  devices                    List registered devices",
      "  revoke                     Revoke the saved device",
      "  disconnect                 Revoke a saved device (alias)",
      "  doctor                     Check local runtime",
      "  serial ports               List local serial ports and show which are allowed",
      "  serial attach              Attach another computer's serial port locally (RFC2217, raw TCP, PTY; Pro plan)",
      "  version                    Show the CLI version",
      "",
      "serial attach options (Pro plan; run `anyremote remote` on this computer first):",
      "      --device <id|name>      Computer that owns the serial port (ids always work; names need a saved login)",
      "      --path <port>           Serial port on that computer (must be allowed by its --serial-allow)",
      "      --baud <n> --data <5-8> --parity <none|even|odd|mark|space> --stop <1|1.5|2> --flow <none|rtscts|xonxoff>",
      "      --rfc2217-port <n>      Local RFC2217 port (default 4000; 0 = any free port)",
      "      --raw-port <n>          Local raw TCP port (default 0 = any free port)",
      "      --pty <link>            Also create a PTY at <link> (needs socat; fixed parameters)",
      "      --control-coalesce-ms <n> Window that batches DTR/RTS changes into one timed sequence, 0-1000 (default 250; 0 = send immediately)",
      "      --session <id>          Resume a session within 15 s of a dropped connection",
      "",
      "Options:",
      "  -h, --help                 Show this help",
      "  -v, --version              Show the CLI version",
      "      --agent-version <value> Override the version reported by this agent",
      "      --reauth               Require browser authorization for remote, even with saved credentials",
      "      --serial-allow <globs>  Expose matching serial ports (comma separated; remote/connect; default none)",
      "      --stream-coalesce-ms <n> Serial stream batching window, 2-50 ms (default 10)",
      "",
      "Environment:",
      "  ANYREMOTE_URL, ANYREMOTE_TOKEN, ANYREMOTE_EMAIL, ANYREMOTE_PASSWORD",
    ].join("\n"),
  );
}

/** `serial attach`：使用本机已登记的设备凭据，把远端串口接到本地 RFC2217 / raw TCP / PTY。 */
async function serialAttach(flags, config) {
  const attach = await runSerialAttach(flags, { config, env: process.env });
  const { events } = attach;
  const interactive = Boolean(process.stderr.isTTY);
  const line = (text) =>
    process.stderr.write(interactive ? `\r\x1b[K${text}` : `${text}\n`);
  const urls = attach.urls;
  print(
    [
      `Attached to ${flags.device}${flags.path ? ` (${flags.path})` : ""} as session ${attach.sessionId}`,
      `  RFC2217: ${urls.rfc2217}   (esptool --port ${urls.rfc2217}, pySerial serial_for_url)`,
      `  raw TCP: ${urls.raw}`,
      ...(urls.pty ? [`  PTY:     ${urls.pty}`] : []),
      "Press Ctrl-C to close the session. Resume within 15 s of a drop with --session.",
    ].join("\n"),
  );
  let quietUntil = 0;
  events.on("status", (text) => {
    if (interactive || Date.now() >= quietUntil) line(text);
    if (!interactive) quietUntil = Date.now() + 10_000;
  });
  events.on("warning", (message) => process.stderr.write(`\n${message}\n`));
  events.on("state", (state) => {
    if (state === "reconnecting")
      process.stderr.write("\nConnection dropped; resuming the session...\n");
  });
  const stop = () => void attach.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const result = await attach.closed;
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  if (interactive) process.stderr.write("\n");
  const { stats } = result;
  print(
    `Closed (${result.reason}). rx ${stats.rxBytes} B, tx ${stats.txBytes} B, bytesLost ${stats.bytesLost}${stats.lossUnknown ? " (loss unknown)" : ""}.`,
  );
  if (result.error) {
    process.exitCode = 1;
    process.stderr.write(`${result.error.message}\n`);
  }
}

/** One transport attempt owns its executor; enrollment recovery starts a new one. */
async function runDeviceSession({
  api,
  paired,
  serialAllow,
  streamCoalesceMs,
  agentVersion,
  signal,
  resumed,
  clearRevokedCredentials,
}) {
  const executor = createLocalToolExecutor({
    serialAllow,
    streamCoalesceMs,
    onSerialSessionClosed: createSerialSessionLogger(),
  });
  let agent;
  let connected = false;
  try {
    await executor.prepare();
    signal.throwIfAborted();
    agent = new DeviceAgent({
      apiClient: api,
      deviceId: paired.device.id,
      deviceToken: paired.deviceToken,
      deviceName: paired.device.name,
      agentVersion,
      executor,
    });
    agent.on("connected", (event) => {
      const restored = resumed && !connected;
      connected = true;
      print({ ...event, ...(restored ? { resumed: true } : {}) });
    });
    agent.on("disconnected", (event) => print(event));
    agent.on("error", (error) => process.stderr.write(`${error.message}\n`));
    agent.on("protocolError", (error) =>
      process.stderr.write(`${error.message}\n`),
    );
    agent.on("request", createRequestLogger());

    const revoked = await new Promise((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener("abort", onStop);
        agent.off("replaced", onStop);
        agent.off("revoked", onRevoked);
      };
      const finish = (wasRevoked) => {
        cleanup();
        resolve(wasRevoked);
      };
      const onStop = () => finish(false);
      const onRevoked = () => finish(true);
      signal.addEventListener("abort", onStop, { once: true });
      agent.once("replaced", onStop);
      agent.once("revoked", onRevoked);
      if (signal.aborted) return onStop();
      try {
        agent.start();
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
    if (revoked) await clearRevokedCredentials();
    return { revoked, connected };
  } finally {
    if (agent) await agent.shutdown();
    else await executor.shutdown?.();
  }
}

async function main(argv = process.argv.slice(2)) {
  if (
    await updateBunxCliIfNeeded({
      argv,
      cliPath: realpathSync(fileURLToPath(import.meta.url)),
      cliVersion: CLI_VERSION,
      packageName: CLI_PACKAGE_NAME,
    })
  )
    return;

  const parsed = parseFlags(argv);
  if (parsed.flags.help || parsed.positional[0] === "help") return help();
  if (parsed.flags.version === true || parsed.positional[0] === "version")
    return print(CLI_VERSION);
  const agentVersionOverride =
    typeof parsed.flags.agent_version === "string"
      ? parsed.flags.agent_version
      : typeof parsed.flags.version === "string"
        ? parsed.flags.version
        : undefined;
  const command = parsed.positional[0] || "remote";
  const config = await loadConfig();
  const serialAllow = resolveSerialAllow({
    flag: parsed.flags.serial_allow,
    saved: config.serialAllow,
  });
  if (
    serialAllow.length > 0 &&
    detectSerialRuntime() === "bun" &&
    ((command === "serial" && parsed.positional[1] !== "attach") ||
      command === "remote" ||
      command === "connect")
  )
    console.error(`Warning: ${SERIAL_BUN_UNSUPPORTED_MESSAGE}`);
  if (command === "serial") {
    const subcommand = parsed.positional[1];
    if (subcommand === "attach") return serialAttach(parsed.flags, config);
    if (subcommand !== "ports")
      throw new Error("Usage: anyremote serial <ports|attach>");
    const manager = new SerialSessionManager({
      binding: createSerialBinding(),
      allow: serialAllow,
    });
    return print({
      allowCount: serialAllow.length,
      ports: await manager.candidates(),
    });
  }
  const selectedBaseUrl = resolveBaseUrl({
    command,
    explicit: parsed.flags.base_url,
    saved: config.baseUrl,
    environment: process.env.ANYREMOTE_URL,
  });
  const baseUrl =
    command === "remote" || command === "login"
      ? applicationOrigin(selectedBaseUrl)
      : selectedBaseUrl;
  const sameOrigin = savedApplicationOrigin(config.baseUrl) === baseUrl;
  const migrateSavedOrigin =
    (command === "remote" || command === "login") && !sameOrigin;
  const originConfig = migrateSavedOrigin
    ? clearConfigFields(config, ["accessToken", "sessionCookie"])
    : config;
  const token =
    parsed.flags.token ||
    originConfig.accessToken ||
    process.env.ANYREMOTE_TOKEN;
  const cookie = originConfig.sessionCookie;
  if (command === "doctor") {
    return print({
      node: process.version,
      platform: detectPlatform(),
      cwd: process.cwd(),
      config: publicConfig(config),
    });
  }
  const api = new ApiClient({ baseUrl, token, cookie });
  if (command === "login") {
    const email = parsed.flags.email || process.env.ANYREMOTE_EMAIL;
    const password = parsed.flags.password || process.env.ANYREMOTE_PASSWORD;
    if (!email || !password)
      throw new Error("--email and --password are required");
    await api.login({ email, password });
    await saveConfig({
      ...(sameOrigin
        ? config
        : clearConfigFields(config, ["device", "deviceToken"])),
      baseUrl,
      accessToken: api.token,
      sessionCookie: api.cookie,
    });
    return print({ loggedIn: true, baseUrl });
  }
  if (command === "logout") {
    const hasCredentials = Boolean(token || cookie);
    let alreadyLoggedOut = !hasCredentials;
    if (hasCredentials) {
      try {
        await api.signOut();
      } catch (error) {
        if (!hasHttpStatus(error, 401) && !hasHttpStatus(error, 404))
          throw error;
        alreadyLoggedOut = true;
      }
    }
    await saveConfig(
      clearConfigFields(config, ["accessToken", "sessionCookie"]),
      { env: process.env },
    );
    return print({
      loggedOut: true,
      ...(alreadyLoggedOut ? { alreadyLoggedOut: true } : {}),
      baseUrl: config.baseUrl || baseUrl,
    });
  }
  if (command === "pair") {
    const pairing = await api.createPairing({
      name: await resolveDeviceName(parsed.flags.name),
      agentVersion: agentVersionOverride || CLI_VERSION,
    });
    print(pairing);
    if (parsed.flags.wait || parsed.flags.code) {
      const code = parsed.flags.code || pairing.code;
      const deadline = Date.now() + 10 * 60 * 1000;
      while (Date.now() < deadline) {
        const state = await api.pollPairing({
          pairingId: pairing.id,
          code,
          pollToken: pairing.pollToken,
        });
        if (state.status === "approved") {
          await saveConfig({
            ...config,
            baseUrl,
            accessToken: api.token,
            sessionCookie: api.cookie,
            device: state.device,
            deviceToken: state.deviceToken,
          });
          return print({ status: state.status, device: state.device });
        }
        if (["expired", "revoked"].includes(state.status))
          throw new Error(`pairing ${state.status}`);
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            (state.pollIntervalSeconds || pairing.pollIntervalSeconds || 3) *
              1000,
          ),
        );
      }
      throw new Error("pairing timed out");
    }
    return;
  }
  if (command === "status") return print(publicConfig(config));
  if (command === "devices") return print(await api.listDevices());
  if (command === "revoke" || command === "disconnect") {
    const deviceId = parsed.flags.device_id || config.device?.id;
    if (!deviceId) {
      if (config.device || config.deviceToken)
        await saveConfig(clearConfigFields(config, ["device", "deviceToken"]), {
          env: process.env,
        });
      return print({ revoked: false, alreadyRevoked: true, deviceId: null });
    }
    const revokeApi =
      !token &&
      !cookie &&
      sameOrigin &&
      config.device?.id === deviceId &&
      typeof config.deviceToken === "string" &&
      config.deviceToken.trim().length > 0
        ? new ApiClient({ baseUrl, token: config.deviceToken })
        : api;
    const result = await revokeApi.revokeDevice(deviceId);
    if (config.device?.id === deviceId)
      await saveConfig(clearConfigFields(config, ["device", "deviceToken"]), {
        env: process.env,
      });
    return print({ ...(result || {}), revoked: true, deviceId });
  }
  if (command === "remote" || command === "connect") {
    if (parsed.flags.serial_allow !== undefined) {
      config.serialAllow = serialAllow;
      await saveConfig(config);
    }
    const streamCoalesceMs =
      parsed.flags.stream_coalesce_ms === undefined
        ? undefined
        : Number(parsed.flags.stream_coalesce_ms);
    if (
      streamCoalesceMs !== undefined &&
      (!Number.isInteger(streamCoalesceMs) ||
        streamCoalesceMs < 2 ||
        streamCoalesceMs > 50)
    )
      throw new Error("--stream-coalesce-ms must be an integer from 2 to 50");
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      let paired = config;
      let resumed =
        command === "remote" &&
        !parsed.flags.reauth &&
        sameOrigin &&
        hasDeviceCredentials(paired);
      let authorize = command === "remote" && !resumed;
      while (!controller.signal.aborted) {
        if (authorize) {
          const enrolled = await enrollRemoteDevice({
            baseUrl,
            name: parsed.flags.name,
            agentVersion: agentVersionOverride,
            noBrowser: Boolean(parsed.flags.no_browser),
            existingDeviceId: sameOrigin ? paired.device?.id : undefined,
            signal: controller.signal,
          });
          controller.signal.throwIfAborted();
          paired = {
            ...(migrateSavedOrigin
              ? clearConfigFields(paired, [
                  "accessToken",
                  "sessionCookie",
                  "device",
                  "deviceToken",
                ])
              : paired),
            ...enrolled,
          };
          await saveConfig(paired);
          print({ status: "approved", device: paired.device });
        }
        if (!hasDeviceCredentials(paired))
          throw new Error("Pair a device first");
        const result = await runDeviceSession({
          api,
          paired,
          serialAllow,
          streamCoalesceMs,
          agentVersion: agentVersionOverride || CLI_VERSION,
          signal: controller.signal,
          resumed,
          clearRevokedCredentials: async () => {
            // Keep the id for the server to decide whether it is reusable.
            paired = { ...paired, baseUrl, deviceToken: undefined };
            try {
              await saveConfig(paired);
            } catch (error) {
              throw new Error(
                `Device authorization was revoked, but saved credentials could not be cleared: ${error.message}`,
              );
            }
          },
        });
        if (!result.revoked) break;

        if (resumed && !result.connected && !controller.signal.aborted) {
          // Only a rejected saved identity gets one interactive recovery.
          // Fresh authorization and live revocation must never loop.
          resumed = false;
          authorize = true;
          process.stderr.write(
            "The saved device authorization is no longer valid. Authorize this computer again.\n",
          );
          continue;
        }
        process.stderr.write(
          "Device authorization was revoked. The saved device token was cleared. Run remote again to approve this computer; its device id is kept when the server still accepts it.\n",
        );
        break;
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

const invokedPath = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (invokedPath === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}

export { main };
