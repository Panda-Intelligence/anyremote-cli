import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "@anyremote/contracts";
import { DeviceAgent } from "../src/agent.js";
import { eventually } from "./helpers/fake-serial.js";

/** A socket whose hello ack the test releases by hand, so frames can be sent in the gap. */
class SlowHelloSocket extends EventEmitter {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor() {
    super();
    this.readyState = SlowHelloSocket.OPEN;
    this.sent = [];
    this.hello = null;
    queueMicrotask(() => this.emit("open"));
  }

  send(raw) {
    const envelope = JSON.parse(raw);
    this.sent.push(envelope);
    if (envelope.type === "hello") this.hello = envelope;
  }

  ack(epoch) {
    this.emit(
      "message",
      JSON.stringify({
        version: PROTOCOL_VERSION,
        type: "hello",
        requestId: this.hello.requestId,
        deviceId: this.hello.deviceId,
        connectionEpoch: epoch,
        payload: { accepted: true },
      }),
    );
  }

  ping() {}

  terminate() {
    this.readyState = SlowHelloSocket.CLOSED;
    queueMicrotask(() => this.emit("close", 1006, ""));
  }

  close(code = 1000, reason = "") {
    this.readyState = SlowHelloSocket.CLOSED;
    queueMicrotask(() => this.emit("close", code, reason));
  }
}

function createAgent(sockets) {
  const agent = new DeviceAgent({
    apiClient: { connectUrl: () => "ws://test" },
    deviceId: "dev-1",
    deviceToken: "token",
    executor: { capabilities: () => ["serial"], serialSessions: () => [] },
    WebSocketImpl: class extends SlowHelloSocket {
      constructor() {
        super();
        sockets.push(this);
      }
    },
    heartbeatMs: 60_000,
  });
  agent.on("error", () => {});
  return agent;
}

test("frames produced before the hello ack wait and leave with the new epoch", async () => {
  const sockets = [];
  const agent = createAgent(sockets);
  try {
    agent.start();
    await once(sockets[0], "open");
    sockets[0].ack("epoch-1");
    assert.equal(agent.connectionEpoch, "epoch-1");
    // Drop the link; the executor keeps streaming while the reconnect is in flight.
    sockets[0].terminate();
    await once(agent, "disconnected");
    await eventually(() => sockets.length === 2);
    const second = sockets[1];
    assert.equal(second.sent.length, 1, "only the hello is on the wire");
    assert.ok(agent.streamSink({ sessionId: "s1", seq: 1, data: "aGk=" }));
    assert.ok(agent.send("result", "r1", { ok: true }));
    assert.equal(
      second.sent.length,
      1,
      "still only the hello while the ack is pending",
    );
    assert.equal(agent.pendingSends.length, 2);
    second.ack("epoch-2");
    assert.equal(second.sent.length, 3);
    assert.deepEqual(
      second.sent.slice(1).map((e) => [e.type, e.connectionEpoch]),
      [
        ["stream", "epoch-2"],
        ["result", "epoch-2"],
      ],
    );
    assert.equal(agent.pendingSends.length, 0);
  } finally {
    agent.stop();
  }
});

test("the pending queue is bounded and sheds the oldest stream frames first", async () => {
  const sockets = [];
  const agent = createAgent(sockets);
  try {
    agent.start();
    await once(sockets[0], "open");
    for (let i = 0; i < 300; i += 1)
      agent.streamSink({ sessionId: "s1", seq: i, data: "x" });
    assert.ok(agent.send("result", "r1", { ok: true }));
    assert.equal(agent.pendingSends.length, 256);
    assert.equal(agent.pendingSends[0].payload.seq, 45);
    assert.equal(agent.pendingSends.at(-1).type, "result");
    const connected = once(agent, "connected");
    sockets[0].ack("epoch-1");
    const [event] = await connected;
    assert.equal(event.droppedWhileConnecting, 45);
  } finally {
    agent.stop();
  }
});

test("1008 'invalid envelope' reconnects; only 1008 'device revoked' ends the agent", async () => {
  const sockets = [];
  const agent = createAgent(sockets);
  const protocolErrors = [];
  agent.on("protocolError", (error) => protocolErrors.push(error.message));
  let revoked = 0;
  agent.on("revoked", () => {
    revoked += 1;
  });
  try {
    agent.start();
    await once(sockets[0], "open");
    sockets[0].ack("epoch-1");
    sockets[0].close(1008, "invalid envelope");
    const [disconnected] = await once(agent, "disconnected");
    assert.equal(revoked, 0);
    assert.equal(agent.shouldReconnect, true);
    assert.ok(agent.reconnectTimer, "a reconnect is scheduled");
    assert.equal(disconnected.reason, "invalid envelope");
    assert.match(protocolErrors[0], /invalid envelope/);
    await eventually(() => sockets.length === 2);
    sockets[1].ack("epoch-2");
    sockets[1].close(1008, "device revoked");
    await once(agent, "revoked");
    assert.equal(revoked, 1);
    assert.equal(agent.shouldReconnect, false);
    assert.equal(agent.reconnectTimer, null);
  } finally {
    agent.stop();
  }
});

test("only an explicit 1012 takeover stops the agent, even before hello acceptance", async () => {
  const sockets = [];
  const agent = createAgent(sockets);
  const terminal = [];
  agent.on("replaced", () => terminal.push("replaced"));
  agent.on("revoked", () => terminal.push("revoked"));
  const reason = "replaced by a newer connection";
  try {
    agent.start();
    await once(sockets[0], "open");
    sockets[0].close(1001, reason);
    await once(agent, "disconnected");
    assert.deepEqual(terminal, []);
    assert.ok(agent.reconnectTimer);
    await eventually(() => sockets.length === 2);
    sockets[0].emit("close", 1012, reason);
    assert.equal(agent.socket, sockets[1]);
    assert.deepEqual(terminal, []);
    assert.ok(agent.send("result", "r1", { ok: true }));
    sockets[1].close(1012, Buffer.from(reason));
    await once(agent, "disconnected");
    assert.deepEqual(terminal, ["replaced"]);
    assert.equal(agent.shouldReconnect, false);
    assert.equal(agent.reconnectTimer, null);
    assert.equal(agent.connectTimer, null);
    assert.equal(agent.pendingSends.length, 0);
  } finally {
    agent.stop();
  }
});

test("result frames produced while socket is null after 1006 are buffered and flushed on reconnect", async () => {
  const sockets = [];
  let releaseTool;
  const toolFinished = new Promise((resolve) => {
    releaseTool = resolve;
  });
  const agent = new DeviceAgent({
    apiClient: { connectUrl: () => "ws://test" },
    deviceId: "dev-1",
    deviceToken: "token",
    executor: {
      capabilities: () => ["serial"],
      serialSessions: () => [],
      execute: async () => {
        await toolFinished;
        return { pid: 42, started: true };
      },
    },
    WebSocketImpl: class extends SlowHelloSocket {
      constructor() {
        super();
        sockets.push(this);
      }
    },
    heartbeatMs: 60_000,
  });
  agent.on("error", () => {});
  try {
    agent.start();
    await once(sockets[0], "open");
    sockets[0].ack("epoch-1");

    // Server dispatches a side-effect tool on epoch-1.
    const requestHandled = once(agent, "request");
    sockets[0].emit(
      "message",
      JSON.stringify({
        version: PROTOCOL_VERSION,
        type: "request",
        requestId: "req-write-1006",
        deviceId: "dev-1",
        connectionEpoch: "epoch-1",
        payload: {
          tool: "process.start",
          arguments: { command: "echo", args: ["ok"] },
          deadline: new Date(Date.now() + 30_000).toISOString(),
        },
      }),
    );

    // 1006 drops the socket BEFORE execution completes.
    sockets[0].terminate();
    await once(agent, "disconnected");
    assert.equal(agent.socket, null);
    assert.equal(
      agent.send("heartbeat", "hb-1", { at: new Date().toISOString() }),
      false,
      "heartbeats are never buffered while disconnected",
    );

    // Tool finishes while this.socket === null (during reconnect backoff).
    releaseTool();
    await requestHandled;
    assert.equal(agent.pendingSends.length, 1);
    assert.equal(agent.pendingSends[0].type, "result");
    assert.equal(agent.pendingSends[0].requestId, "req-write-1006");

    // Reconnect completes and hello is acked with epoch-2.
    await eventually(() => sockets.length === 2);
    sockets[1].ack("epoch-2");
    const flushed = sockets[1].sent.find(
      (entry) =>
        entry.type === "result" && entry.requestId === "req-write-1006",
    );
    assert.ok(flushed, "buffered result frame is flushed on reconnect");
    assert.equal(flushed.connectionEpoch, "epoch-2");
    assert.equal(flushed.payload.status, "success");
    assert.deepEqual(flushed.payload.output, { pid: 42, started: true });
    assert.equal(agent.pendingSends.length, 0);
  } finally {
    agent.stop();
  }
});

test("result frames whose socket.send throws are buffered and delivered after reconnect", async () => {
  const sockets = [];
  const agent = createAgent(sockets);
  try {
    agent.start();
    await once(sockets[0], "open");
    sockets[0].ack("epoch-1");

    // Simulate a half-open socket throwing right as a result is written.
    sockets[0].send = () => {
      throw new Error("EPIPE");
    };
    assert.equal(
      agent.send("result", "req-epipe", {
        status: "success",
        output: { ok: 1 },
      }),
      true,
    );
    assert.equal(agent.pendingSends.length, 1);

    sockets[0].terminate();
    await once(agent, "disconnected");
    await eventually(() => sockets.length === 2);
    sockets[1].ack("epoch-2");

    const flushed = sockets[1].sent.find(
      (entry) => entry.type === "result" && entry.requestId === "req-epipe",
    );
    assert.ok(flushed);
    assert.equal(flushed.connectionEpoch, "epoch-2");
    assert.equal(agent.pendingSends.length, 0);
  } finally {
    agent.stop();
  }
});

test("expired buffered results are skipped on flush and stop() clears pendingSends", async () => {
  const sockets = [];
  const agent = createAgent(sockets);
  try {
    agent.start();
    await once(sockets[0], "open");
    sockets[0].ack("epoch-1");
    sockets[0].terminate();
    await once(agent, "disconnected");

    assert.equal(
      agent.defer(
        "result",
        "req-stale",
        { status: "success" },
        Date.now() - 10,
      ),
      true,
    );
    assert.equal(
      agent.send("result", "req-fresh", { status: "success" }),
      true,
    );
    await eventually(() => sockets.length === 2);
    sockets[1].ack("epoch-2");

    assert.equal(
      sockets[1].sent.some((entry) => entry.requestId === "req-stale"),
      false,
      "expired result is not flushed",
    );
    assert.equal(
      sockets[1].sent.some((entry) => entry.requestId === "req-fresh"),
      true,
      "fresh result is flushed",
    );

    sockets[1].terminate();
    await once(agent, "disconnected");
    assert.equal(
      agent.send("result", "req-before-stop", { status: "success" }),
      true,
    );
    assert.equal(agent.pendingSends.length, 1);
    agent.stop();
    assert.equal(agent.pendingSends.length, 0);
    assert.equal(
      agent.send("result", "req-after-stop", { status: "success" }),
      false,
    );
  } finally {
    agent.stop();
  }
});
