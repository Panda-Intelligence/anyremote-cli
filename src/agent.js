import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import {
  connectionEnvelopeSchema,
  PROTOCOL_VERSION,
  toolRequestSchema,
} from "@anyremote/contracts";
import WebSocket from "ws";
import { serializeToolError } from "./errors.js";
import { detectPlatform } from "./platform.js";
import { CLI_VERSION } from "./version.js";

const PENDING_SEND_MAX_ENTRIES = 256;
const PENDING_SEND_MAX_BYTES = 1_000_000;
const MAX_COMPLETED_REQUESTS = 1024;
const COMPLETED_RESULT_RETENTION_MS = 60_000;
const MAX_COMPLETED_RESULT_BYTES = 8 * 1024 * 1024;
const SCREEN_CAPTURE_RESULT_RESERVATION_BYTES = 1_500_000;
const MAX_ACTIVE_SCREEN_CAPTURES = 1;
const LOCAL_CLOSE_REASONS = Object.freeze({
  CONNECTION_TIMEOUT: "connection timeout",
  HEARTBEAT_TIMEOUT: "heartbeat timeout",
  HEARTBEAT_SEND_FAILED: "heartbeat send failed",
  HELLO_SEND_FAILED: "hello send failed",
  UNEXPECTED_HTTP_RESPONSE: "unexpected HTTP response",
  CONNECTION_TERMINATED: "connection terminated",
});

function payloadHash(payload) {
  const comparable = {
    deviceId: payload.deviceId,
    tool: payload.tool,
    arguments: payload.arguments,
  };
  return createHash("sha256").update(JSON.stringify(comparable)).digest("hex");
}

function outcomeUnknownResult(requestId) {
  return {
    status: "unknown",
    error: {
      code: "OUTCOME_UNKNOWN",
      message: "request result is no longer retained; it was not re-executed",
      requestId,
    },
  };
}

function serializedResultBytes(result) {
  return Buffer.byteLength(JSON.stringify(result));
}

export class DeviceAgent extends EventEmitter {
  constructor({
    apiClient,
    deviceId,
    deviceToken,
    deviceName,
    agentVersion = CLI_VERSION,
    executor,
    reconnect = true,
    WebSocketImpl = WebSocket,
    heartbeatMs = 20_000,
    connectTimeoutMs = 15_000,
  } = {}) {
    super();
    if (!apiClient || !deviceId || !deviceToken || !executor)
      throw new Error(
        "apiClient, deviceId, deviceToken and executor are required",
      );
    this.apiClient = apiClient;
    this.deviceId = deviceId;
    this.deviceToken = deviceToken;
    this.deviceName = deviceName || `${process.platform} device`;
    this.agentVersion = agentVersion;
    this.executor = executor;
    this.shouldReconnect = reconnect;
    this.WebSocketImpl = WebSocketImpl;
    this.heartbeatMs = heartbeatMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.connectionStartedAt = null;
    this.socketOpenedAt = null;
    this.connectionEpoch = randomUUID();
    this.socket = null;
    this.heartbeatTimer = null;
    this.connectTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.socketAlive = false;
    this.stopping = false;
    this.completed = new Map();
    this.completedResultBytes = 0;
    this.reservedCompletedResultBytes = 0;
    this.activeScreenCaptures = 0;
    this.completedCleanupTimer = null;
    this.inFlight = new Set();
    this.localCloseReasons = new WeakMap();
    // Nothing but the hello leaves the socket until the server has acked it:
    // the ack carries the connection epoch every later envelope must repeat.
    // Frames produced meanwhile (serial streams, results) wait here, bounded.
    this.handshaken = false;
    this.pendingSends = [];
    this.pendingSendBytes = 0;
    this.droppedWhileConnecting = 0;
    this.executor.setDeviceId?.(deviceId);
    this.streamSink = (frame) => this.send("stream", frame.sessionId, frame);
  }

  start() {
    this.stopping = false;
    this.open();
    return this;
  }

  stop() {
    this.stopping = true;
    this.shouldReconnect = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
    const socket = this.socket;
    this.socket = null;
    this.socketAlive = false;
    this.handshaken = false;
    this.pendingSends = [];
    this.pendingSendBytes = 0;
    if (socket) {
      // 对端不回应 close 时，不能让 WebSocket 的默认长超时拖住 CLI 退出。
      const deadline = setTimeout(() => socket.terminate(), 1000);
      deadline.unref();
      socket.once("close", () => clearTimeout(deadline));
      socket.close(1000, "client stopped");
    }
  }

  async shutdown() {
    this.stop();
    await this.executor.shutdown?.();
  }

  open() {
    if (this.stopping || this.socket) return;
    this.reconnectTimer = null;
    const url = this.apiClient.connectUrl(this.deviceId);
    this.connectionStartedAt = performance.now();
    this.socketOpenedAt = null;
    let socket;
    try {
      socket = new this.WebSocketImpl(url, {
        headers: { authorization: `Bearer ${this.deviceToken}` },
      });
    } catch (error) {
      this.emit("error", error);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.socketAlive = false;
    this.connectTimer = setTimeout(() => {
      if (this.socket !== socket) return;
      this.emit("error", new Error("WebSocket connection timed out"));
      this.terminateSocket(socket, LOCAL_CLOSE_REASONS.CONNECTION_TIMEOUT);
    }, this.connectTimeoutMs);
    socket.on("open", () => this.handleOpen(socket));
    socket.on("pong", () => this.handlePong(socket));
    socket.on("message", (data) => this.handleMessage(socket, data));
    socket.on("error", (error) => this.emit("error", error));
    socket.on("unexpected-response", (_request, response) => {
      response.resume();
      if ([401, 403, 404].includes(response.statusCode)) {
        this.stop();
        this.emit("revoked");
      } else {
        this.terminateSocket(
          socket,
          LOCAL_CLOSE_REASONS.UNEXPECTED_HTTP_RESPONSE,
        );
      }
    });
    socket.on("close", (code, reason) =>
      this.handleClose(socket, code, reason),
    );
  }

  handleOpen(socket = this.socket) {
    if (!socket || this.socket !== socket) return;
    this.socketOpenedAt = performance.now();
    this.socketAlive = true;
    this.handshaken = false;
    const capabilities = this.executor.capabilities?.() ?? [];
    const sessions = this.executor.serialSessions?.() ?? [];
    if (
      !this.send("hello", randomUUID(), {
        deviceToken: this.deviceToken,
        name: this.deviceName,
        platform: detectPlatform(),
        agentVersion: this.agentVersion,
        ...(capabilities.length > 0 ? { capabilities } : {}),
        ...(sessions.length > 0 ? { sessions } : {}),
      })
    )
      this.terminateSocket(socket, LOCAL_CLOSE_REASONS.HELLO_SEND_FAILED);
  }

  handlePong(socket) {
    if (this.socket === socket) this.socketAlive = true;
  }

  handleClose(socket, code, reason) {
    if (this.socket !== socket) return;
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.socket = null;
    this.socketAlive = false;
    this.handshaken = false;
    const remoteReason = reason?.toString() ?? "";
    const localReason = this.localCloseReasons.get(socket) ?? "";
    this.localCloseReasons.delete(socket);
    const reasonText = remoteReason || localReason;
    this.emit("disconnected", { code, reason: reasonText });
    // 服务重启也会发 1012，只有明确的设备接管才终止重连。
    if (code === 1012 && remoteReason === "replaced by a newer connection") {
      this.stop();
      this.emit("replaced");
      return;
    }
    // 1008 is also what the server uses for protocol slips ("invalid envelope",
    // "connection epoch conflict"); only an explicit revocation ends the agent.
    if (code === 1008 && /revoke/i.test(reasonText)) {
      this.stop();
      this.emit("revoked");
      return;
    }
    if (code === 1008)
      this.emit(
        "protocolError",
        new Error(`server closed the connection: ${reasonText || "policy"}`),
      );
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (this.stopping || !this.shouldReconnect || this.reconnectTimer) return;
    const delay =
      Math.min(30_000, 250 * 2 ** this.reconnectAttempt) +
      Math.round(Math.random() * 250);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  terminateSocket(socket, reason = LOCAL_CLOSE_REASONS.CONNECTION_TERMINATED) {
    if (this.socket !== socket) return;
    this.localCloseReasons.set(socket, reason);
    try {
      if (typeof socket.terminate === "function") socket.terminate();
      else socket.close();
    } catch (error) {
      this.emit("error", error);
      this.handleClose(socket, 1006, "");
    }
  }

  send(type, requestId, payload) {
    if (!this.socket || this.socket.readyState !== this.WebSocketImpl.OPEN) {
      // Buffer completed tool results while reconnecting so a transient 1006
      // right as execution finishes does not silently drop the result frame.
      if (type === "result" && !this.stopping && this.shouldReconnect)
        return this.defer(type, requestId, payload);
      return false;
    }
    if (type !== "hello" && !this.handshaken)
      return this.defer(type, requestId, payload);
    const envelope = {
      version: PROTOCOL_VERSION,
      type,
      requestId,
      deviceId: this.deviceId,
      connectionEpoch: this.connectionEpoch,
      payload,
    };
    try {
      this.socket.send(JSON.stringify(envelope));
      return true;
    } catch {
      if (type === "result" && !this.stopping && this.shouldReconnect)
        return this.defer(type, requestId, payload);
      return false;
    }
  }

  /** Queue an envelope until the hello ack; oldest stream frames give way when full. */
  defer(type, requestId, payload, expiresAt = null) {
    const bytes = JSON.stringify(payload ?? null).length;
    if (bytes > PENDING_SEND_MAX_BYTES) {
      this.droppedWhileConnecting += 1;
      return false;
    }
    if (type === "result") {
      const existingIndex = this.pendingSends.findIndex(
        (entry) => entry.type === "result" && entry.requestId === requestId,
      );
      if (existingIndex >= 0) {
        const [existing] = this.pendingSends.splice(existingIndex, 1);
        this.pendingSendBytes -= existing.bytes;
      }
    }
    while (
      this.pendingSends.length > 0 &&
      (this.pendingSends.length >= PENDING_SEND_MAX_ENTRIES ||
        this.pendingSendBytes + bytes > PENDING_SEND_MAX_BYTES)
    ) {
      const index = this.pendingSends.findIndex(
        (entry) => entry.type === "stream",
      );
      if (index < 0) {
        this.droppedWhileConnecting += 1;
        return false;
      }
      const [dropped] = this.pendingSends.splice(index, 1);
      this.pendingSendBytes -= dropped.bytes;
      this.droppedWhileConnecting += 1;
    }
    const entryExpiresAt =
      expiresAt ??
      (type === "result" ? Date.now() + COMPLETED_RESULT_RETENTION_MS : null);
    this.pendingSends.push({
      type,
      requestId,
      payload,
      bytes,
      expiresAt: entryExpiresAt,
    });
    this.pendingSendBytes += bytes;
    return true;
  }

  flushPendingSends() {
    const pending = this.pendingSends;
    this.pendingSends = [];
    this.pendingSendBytes = 0;
    const now = Date.now();
    for (let i = 0; i < pending.length; i += 1) {
      const entry = pending[i];
      if (entry.expiresAt && entry.expiresAt <= now) continue;
      if (!this.send(entry.type, entry.requestId, entry.payload)) {
        if (!this.stopping && this.shouldReconnect) {
          for (let j = i + 1; j < pending.length; j += 1) {
            const remaining = pending[j];
            if (remaining.type !== "result") continue;
            if (remaining.expiresAt && remaining.expiresAt <= now) continue;
            this.defer(
              remaining.type,
              remaining.requestId,
              remaining.payload,
              remaining.expiresAt,
            );
          }
        }
        break;
      }
    }
  }

  deleteCompleted(requestId) {
    const entry = this.completed.get(requestId);
    if (!entry) return;
    this.completed.delete(requestId);
    this.completedResultBytes -= entry.resultBytes;
  }

  pruneCompletedResults(now = Date.now()) {
    for (const [requestId, entry] of this.completed) {
      if (!entry.expiresAt || entry.expiresAt > now) continue;
      this.completedResultBytes -= entry.resultBytes;
      entry.result = outcomeUnknownResult(requestId);
      entry.resultBytes = 0;
      entry.expiresAt = null;
    }
    this.scheduleCompletedCleanup();
  }

  scheduleCompletedCleanup() {
    if (this.completedCleanupTimer) {
      clearTimeout(this.completedCleanupTimer);
      this.completedCleanupTimer = null;
    }
    let nextExpiry = Infinity;
    for (const entry of this.completed.values()) {
      if (entry.expiresAt && entry.expiresAt < nextExpiry)
        nextExpiry = entry.expiresAt;
    }
    if (!Number.isFinite(nextExpiry)) return;
    this.completedCleanupTimer = setTimeout(
      () => {
        this.completedCleanupTimer = null;
        this.pruneCompletedResults();
      },
      Math.max(0, nextExpiry - Date.now()),
    );
    this.completedCleanupTimer.unref?.();
  }

  rememberCompleted(requestId, hash, result) {
    const resultBytes = serializedResultBytes(result);
    const canRetainResult =
      this.completedResultBytes +
        this.reservedCompletedResultBytes +
        resultBytes <=
      MAX_COMPLETED_RESULT_BYTES;
    const retainedResult = canRetainResult
      ? result
      : outcomeUnknownResult(requestId);
    const retainedBytes = canRetainResult ? resultBytes : 0;
    this.completed.set(requestId, {
      hash,
      result: retainedResult,
      resultBytes: retainedBytes,
      expiresAt: retainedBytes
        ? Date.now() + COMPLETED_RESULT_RETENTION_MS
        : null,
    });
    this.completedResultBytes += retainedBytes;
    while (this.completed.size > MAX_COMPLETED_REQUESTS)
      this.deleteCompleted(this.completed.keys().next().value);
    this.scheduleCompletedCleanup();
    return resultBytes;
  }

  async handleMessage(socket, data) {
    if (data === undefined) {
      data = socket;
      socket = this.socket;
    }
    if (this.socket !== socket) return;
    let parsed;
    try {
      parsed = JSON.parse(
        Buffer.isBuffer(data) ? data.toString("utf8") : String(data),
      );
    } catch (error) {
      this.emit("protocolError", error);
      return;
    }
    const result = connectionEnvelopeSchema.safeParse(parsed);
    if (!result.success || result.data.deviceId !== this.deviceId) {
      this.emit("protocolError", new Error("invalid connection envelope"));
      return;
    }
    const envelope = result.data;
    if (envelope.type === "hello") {
      if (
        envelope.payload &&
        typeof envelope.payload === "object" &&
        envelope.payload.accepted === true
      ) {
        this.connectionEpoch = envelope.connectionEpoch;
        this.handshaken = true;
        this.reconnectAttempt = 0;
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
        clearInterval(this.heartbeatTimer);
        const connectedAt = performance.now();
        const startedAt = this.connectionStartedAt ?? connectedAt;
        const openedAt = this.socketOpenedAt ?? connectedAt;
        this.emit("connected", {
          deviceId: this.deviceId,
          connectionEpoch: this.connectionEpoch,
          openMs: openedAt - startedAt,
          helloMs: connectedAt - openedAt,
          elapsedMs: connectedAt - startedAt,
          ...(this.droppedWhileConnecting > 0
            ? { droppedWhileConnecting: this.droppedWhileConnecting }
            : {}),
        });
        this.droppedWhileConnecting = 0;
        this.flushPendingSends();
        this.heartbeatTimer = setInterval(() => {
          if (this.socket !== socket || this.stopping) return;
          if (socket.readyState !== this.WebSocketImpl.OPEN) {
            this.terminateSocket(
              socket,
              LOCAL_CLOSE_REASONS.HEARTBEAT_SEND_FAILED,
            );
            return;
          }
          if (typeof socket.ping === "function") {
            if (!this.socketAlive) {
              this.emit("error", new Error("WebSocket heartbeat timed out"));
              this.terminateSocket(
                socket,
                LOCAL_CLOSE_REASONS.HEARTBEAT_TIMEOUT,
              );
              return;
            }
            this.socketAlive = false;
            try {
              socket.ping();
            } catch (error) {
              this.emit("error", error);
              this.terminateSocket(
                socket,
                LOCAL_CLOSE_REASONS.HEARTBEAT_SEND_FAILED,
              );
              return;
            }
          }
          if (
            !this.send("heartbeat", randomUUID(), {
              at: new Date().toISOString(),
            })
          )
            this.terminateSocket(
              socket,
              LOCAL_CLOSE_REASONS.HEARTBEAT_SEND_FAILED,
            );
        }, this.heartbeatMs);
      }
      return;
    }
    if (envelope.connectionEpoch !== this.connectionEpoch) {
      this.emit("protocolError", new Error("invalid connection epoch"));
      return;
    }
    if (envelope.type === "request") await this.handleRequest(envelope);
    else if (envelope.type === "stream") {
      // 串流帧不走请求/幂等缓存；内容只交给会话管理器，不记录日志。
      try {
        this.executor.handleStreamFrame?.(envelope.payload, this.streamSink);
      } catch (error) {
        this.emit("protocolError", error);
      }
    } else if (envelope.type === "cancel") this.emit("cancel", envelope);
  }

  async handleRequest(envelope) {
    this.pruneCompletedResults();
    const request = toolRequestSchema.safeParse({
      ...envelope.payload,
      requestId: envelope.requestId,
      deviceId: this.deviceId,
    });
    if (!request.success) {
      this.send("result", envelope.requestId, {
        status: "error",
        error: {
          code: "VALIDATION_ERROR",
          message: request.error.message,
          requestId: envelope.requestId,
        },
      });
      return;
    }
    const input = request.data;
    const hash = payloadHash(input);
    const previous = this.completed.get(input.requestId);
    if (previous) {
      if (previous.hash !== hash) {
        this.send("result", input.requestId, {
          status: "error",
          error: {
            code: "CONFLICT",
            message: "requestId was already used with different arguments",
            requestId: input.requestId,
          },
        });
      } else {
        this.send("result", input.requestId, previous.result);
      }
      return;
    }
    if (this.inFlight.has(input.requestId)) return;
    const isScreenCapture = input.tool === "screen.capture";
    if (
      isScreenCapture &&
      (this.activeScreenCaptures >= MAX_ACTIVE_SCREEN_CAPTURES ||
        this.completedResultBytes +
          this.reservedCompletedResultBytes +
          SCREEN_CAPTURE_RESULT_RESERVATION_BYTES >
          MAX_COMPLETED_RESULT_BYTES)
    ) {
      const result = {
        status: "error",
        error: {
          code: "RATE_LIMITED",
          message: "Screen capture capacity is full; try again shortly.",
          requestId: input.requestId,
        },
      };
      this.rememberCompleted(input.requestId, hash, result);
      this.send("result", input.requestId, result);
      this.emit("request", {
        requestId: input.requestId,
        tool: input.tool,
        status: result.status,
        elapsedMs: 0,
        executionMs: 0,
        resultBytes: serializedResultBytes(result),
      });
      return;
    }
    this.inFlight.add(input.requestId);
    let captureExecutionStarted = false;
    let releaseCaptureReservation = () => {};
    if (isScreenCapture) {
      this.activeScreenCaptures += 1;
      this.reservedCompletedResultBytes +=
        SCREEN_CAPTURE_RESULT_RESERVATION_BYTES;
      let reservationReleased = false;
      releaseCaptureReservation = () => {
        if (reservationReleased) return;
        reservationReleased = true;
        this.activeScreenCaptures -= 1;
        this.reservedCompletedResultBytes -=
          SCREEN_CAPTURE_RESULT_RESERVATION_BYTES;
      };
    }
    const startedAt = performance.now();
    let executionStartedAt;
    let executionMs = 0;
    let result;
    let timeoutId;
    try {
      const deadline = new Date(input.deadline).getTime();
      const remaining = deadline - Date.now();
      if (!Number.isFinite(deadline) || remaining <= 0)
        throw new Error("request deadline exceeded");
      const timeout = new Promise((_, reject) => {
        const timeoutError = new Error("request deadline exceeded");
        timeoutError.code = "OUTCOME_UNKNOWN";
        timeoutId = setTimeout(() => reject(timeoutError), remaining);
      });
      executionStartedAt = performance.now();
      const execution = Promise.resolve(
        this.executor.execute(input.tool, input.arguments, {
          requestId: input.requestId,
          deadline,
        }),
      );
      captureExecutionStarted = true;
      if (isScreenCapture)
        execution.then(releaseCaptureReservation, releaseCaptureReservation);
      const output = await Promise.race([execution, timeout]);
      result = { status: "success", output };
    } catch (error) {
      if (error?.code === "OUTCOME_UNKNOWN") {
        result = {
          status: "unknown",
          error: {
            code: "OUTCOME_UNKNOWN",
            message: error.message,
            requestId: input.requestId,
          },
        };
      } else {
        result = {
          status: "error",
          error: {
            ...serializeToolError(error),
            requestId: input.requestId,
          },
        };
      }
    } finally {
      if (executionStartedAt !== undefined)
        executionMs = performance.now() - executionStartedAt;
      if (timeoutId) clearTimeout(timeoutId);
      this.inFlight.delete(input.requestId);
      if (isScreenCapture && !captureExecutionStarted)
        releaseCaptureReservation();
    }
    const resultBytes = this.rememberCompleted(input.requestId, hash, result);
    this.send("result", input.requestId, result);
    // 事件只携带 allowlist 元数据；调用方不应通过诊断日志接触原始参数
    // 或执行结果中的路径、文件内容、命令和环境变量。
    this.emit("request", {
      requestId: input.requestId,
      tool: input.tool,
      status: result.status,
      elapsedMs: performance.now() - startedAt,
      executionMs,
      resultBytes,
    });
  }
}
