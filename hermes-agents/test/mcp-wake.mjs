// Unit tests for mcp.js + plugin.js wake & Buzz MCP bridge + real `hermes -p copywriter acp`
// smoke test with an HTTP MCP server passed in session/new.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";

import { AcpConnection } from "../acp.js";
import {
  toolsFingerprint,
  toBase64,
  makeBuzzClient,
  mcpContent,
  handleMcpMessage,
} from "../mcp.js";

// ── 1. Unit tests for mcp.js ───────────────────────────────────────────────

const tA = {
  name: "creative_studio_tools",
  description: "List Creative Studio tools",
  inputSchema: { type: "object", properties: {} },
  call: async () => "ok",
};
const tB = {
  name: "creative_studio_call",
  description: "Call a Creative Studio tool",
  inputSchema: { type: "object", properties: { tool: { type: "string" } } },
  call: async () => "ok",
};

assert.equal(toolsFingerprint([]), "");
assert.equal(toolsFingerprint(undefined), "");
assert.equal(
  toolsFingerprint([tA, tB]),
  toolsFingerprint([tB, tA]),
  "toolsFingerprint should be order-independent",
);
assert.equal(toBase64(Uint8Array.from([72, 105])), "SGk=");
assert.deepEqual(mcpContent("hello"), [{ type: "text", text: "hello" }]);
assert.deepEqual(mcpContent({ data: "AA==", type: "image/png", text: "cap" }), [
  { type: "image", data: "AA==", mimeType: "image/png" },
  { type: "text", text: "cap" },
]);

const unitTools = [
  {
    name: "demo_tool",
    description: "Demo",
    inputSchema: { type: "object", properties: { fail: { type: "boolean" } } },
    call: async (client, context, args) => {
      if (args.fail) throw new Error("boom");
      return `ran:${client.key}:${context.channel}:${Boolean(context.topLevel)}`;
    },
  },
];
const unitCtx = {
  client: makeBuzzClient(
    {
      key: "agent-1",
      pubkey: "a".repeat(64),
      owner: "b".repeat(64),
      attention: false,
      query: async () => [],
      publish: async (e) => e,
      upload: async () => ({ url: "https://example.invalid/u" }),
      media: async () => ({}),
      gitAuth: async () => ({}),
      remember: async () => {},
    },
    {},
  ),
  context: { channel: "chan-1", topLevel: true },
};

const initRes = await handleMcpMessage(
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
  { getTools: () => unitTools, getContext: () => unitCtx },
);
assert.equal(initRes.result.serverInfo.name, "buzz-hermes");
assert.match(initRes.result.instructions, /Creative Studio/);

assert.equal(await handleMcpMessage({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);

const listRes = await handleMcpMessage(
  { jsonrpc: "2.0", id: 2, method: "tools/list" },
  { getTools: () => unitTools },
);
assert.deepEqual(listRes.result.tools.map((t) => t.name), ["demo_tool"]);

const callOk = await handleMcpMessage(
  { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "demo_tool", arguments: {} } },
  { getTools: () => unitTools, getContext: () => unitCtx },
);
assert.equal(callOk.result.isError, undefined);
assert.equal(callOk.result.content[0].text, "ran:agent-1:chan-1:true");

const callErr = await handleMcpMessage(
  { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "demo_tool", arguments: { fail: true } } },
  { getTools: () => unitTools, getContext: () => unitCtx },
);
assert.equal(callErr.result.isError, true);
assert.equal(callErr.result.content[0].text, "boom");

const callBadArgs = await handleMcpMessage(
  { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "demo_tool", arguments: [1, 2] } },
  { getTools: () => unitTools, getContext: () => unitCtx },
);
assert.equal(callBadArgs.result.isError, true);

const callMissing = await handleMcpMessage(
  { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "missing", arguments: {} } },
  { getTools: () => unitTools, getContext: () => unitCtx },
);
assert.equal(callMissing.result.isError, true);

console.log("ok   mcp.js unit assertions");

// ── 2. Built plugin.js checks (manifest, wake, host.serveMcp forwarding) ───

const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url)));
assert.equal(manifest.host.mcp, true, "manifest.host.mcp must be true");

const builtText = readFileSync(new URL("../plugin.js", import.meta.url), "utf8");
assert.equal(/\bnode:[a-z]+/i.test(builtText), false, "plugin.js must not reference node:* modules");
assert.equal(/\bBuffer\b/.test(builtText), false, "plugin.js must not reference Node Buffer");

const plugin = await import("../plugin.js");
const newSessionCalls = [];
const promptCalls = [];
const servedHandlers = [];
const closedServers = [];
const effects = [];

const fakeTools = [
  {
    name: "creative_studio_call",
    description: "Call a studio tool",
    inputSchema: { type: "object", properties: { tool: { type: "string" } } },
    call: async (_client, context, args) => `studio:${context.channel}:${context.root ?? "top"}:${args.tool}`,
  },
];

let acpFeed;
const fakeHost = {
  async runCommand(id) {
    if (id === "home") return "/tmp";
    if (id === "profiles") return "copywriter\nstrategist\n";
    return "";
  },
  async spawn(_id, options) {
    acpFeed = options.onStdout;
    let buf = "";
    let sessionSeq = 0;
    return {
      write(chunk) {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            acpFeed(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })}\n`);
          } else if (msg.method === "session/new") {
            sessionSeq += 1;
            const sessionId = `sess-${sessionSeq}`;
            newSessionCalls.push({ sessionId, params: msg.params });
            acpFeed(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId } })}\n`);
          } else if (msg.method === "session/prompt") {
            const text = msg.params.prompt.map((p) => p.text ?? "").join("\n");
            promptCalls.push({ sessionId: msg.params.sessionId, text });
            acpFeed(
              `${JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: msg.params.sessionId,
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: `Handled:${msg.params.sessionId}` },
                  },
                },
              })}\n`,
            );
            acpFeed(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })}\n`);
          }
        }
      },
      async kill() {},
      exited: new Promise(() => {}),
    };
  },
  async serveMcp(handler) {
    const token = crypto.randomBytes(8).toString("hex");
    servedHandlers.push(handler);
    let markClosed;
    const closed = new Promise((r) => (markClosed = r));
    return {
      url: "http://127.0.0.1:49999/mcp",
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
      closed,
      async close() {
        closedServers.push(token);
        markClosed();
      },
    };
  },
};

let agentType;
await plugin.apply({
  react: { createElement() {}, useState() {}, useEffect() {} },
  agents: {
    register: (t) => (agentType = t),
    tools: () => fakeTools,
  },
  host: fakeHost,
  pluginOwner: { id: "hermes.agents" },
  effect: (fn) => effects.push(fn()),
});

const OWNER = "a".repeat(64);
const AGENT = "b".repeat(64);
const THREAD_ROOT = "c".repeat(64);
const published = [];
const agentHandle = {
  key: "hermes-copywriter",
  pubkey: AGENT,
  name: "Copywriter",
  owner: OWNER,
  attention: false,
  async query() {
    return [];
  },
  async publish(ev) {
    published.push(ev);
    return { ...ev, id: "e".repeat(64), created_at: 100 };
  },
  async upload() {
    return { url: "https://example.invalid/u" };
  },
  async media() {
    return {};
  },
  async gitAuth() {
    return {};
  },
  async remember() {},
};

async function runDelivery(trigger, channelId = "chan-studio") {
  let done;
  let ignored = false;
  await agentType.run({
    trigger,
    channelId,
    agent: agentHandle,
    config: { profile: "copywriter" },
    signal: new AbortController().signal,
    workingUntil: (p) => (done = p),
    acknowledged() {},
    ignored: () => (ignored = true),
    step() {},
    interruptible() {},
    current: () => true,
  });
  return ignored ? "ignored" : await done;
}

// 2a. Top-level wake
const resTop = await runDelivery({
  type: "wake",
  pluginId: "creative-studio",
  topLevel: true,
  text: "Claim request req-123 and run it.",
});
assert.deepEqual(resTop, { ok: true });
assert.equal(newSessionCalls.length, 1);
assert.equal(newSessionCalls[0].params.mcpServers.length, 1);
assert.equal(newSessionCalls[0].params.mcpServers[0].name, "buzz");
assert.equal(newSessionCalls[0].params.mcpServers[0].type, "http");
assert.match(promptCalls[0].text, /Buzz tools available in this conversation via the buzz MCP server: creative_studio_call/);
assert.match(promptCalls[0].text, /Notification from creative-studio/);
assert.match(promptCalls[0].text, /Claim request req-123/);
assert.equal(published[0].content, "Handled:sess-1");
assert.deepEqual(published[0].tags, [["h", "chan-studio"]]);

// Invoke served MCP handler for top-level context to verify Buzz tool context binding
const topToolCall = await servedHandlers[0]({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "creative_studio_call", arguments: { tool: "claim_request" } },
});
assert.equal(topToolCall.result.content[0].text, "studio:chan-studio:top:claim_request");

// 2b. Threaded wake with root
const resThread = await runDelivery({
  type: "wake",
  pluginId: "creative-studio",
  root: THREAD_ROOT,
  text: "Check thread feedback req-456.",
});
assert.deepEqual(resThread, { ok: true });
assert.equal(newSessionCalls.length, 2);
assert.deepEqual(published[1].tags, [["h", "chan-studio"], ["e", THREAD_ROOT, "", "reply"]]);
const threadToolCall = await servedHandlers[1]({
  jsonrpc: "2.0",
  id: 2,
  method: "tools/call",
  params: { name: "creative_studio_call", arguments: { tool: "finish_request" } },
});
assert.equal(threadToolCall.result.content[0].text, `studio:chan-studio:${THREAD_ROOT}:finish_request`);

// 2c. Empty wake text ignored
assert.equal(await runDelivery({ type: "wake", pluginId: "creative-studio", text: "   " }), "ignored");

for (const cleanup of effects) cleanup?.();
assert.equal(closedServers.length, 2, "disposing plugin closes active MCP servers");
console.log("ok   plugin.js wake + serveMcp forwarding");

// ── 3. Real `hermes -p copywriter acp` HTTP MCP handshake smoke test ───────

const token = crypto.randomBytes(12).toString("hex");
const sessionId = crypto.randomBytes(12).toString("hex");
const seenHttpMethods = [];

const httpServer = http.createServer((req, res) => {
  const auth = req.headers.authorization || "";
  if (req.url !== "/mcp" || auth !== `Bearer ${token}`) {
    res.writeHead(404);
    res.end();
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { allow: "POST" });
    res.end();
    return;
  }
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", async () => {
    const msg = JSON.parse(body);
    seenHttpMethods.push(msg.method);
    const reply = await handleMcpMessage(msg, {
      getTools: () => fakeTools,
      getContext: () => ({ client: agentHandle, context: { channel: "chan-studio", topLevel: true } }),
    });
    const headers = { "cache-control": "no-store", "mcp-session-id": sessionId };
    if (reply === undefined) {
      res.writeHead(202, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, "content-type": "application/json" });
    res.end(JSON.stringify(reply));
  });
});

await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
const { port } = httpServer.address();
const mcpServers = [
  {
    type: "http",
    name: "buzz",
    url: `http://127.0.0.1:${port}/mcp`,
    headers: [{ name: "Authorization", value: `Bearer ${token}` }],
  },
];

const child = spawn("hermes", ["-p", "copywriter", "acp"], {
  cwd: homedir(),
  stdio: ["pipe", "pipe", "pipe"],
});
let stderr = "";
child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
const acp = new AcpConnection(
  { write: (t) => child.stdin.write(t) },
  { log: (m) => console.error("[hermes acp]", m) },
);
child.stdout.setEncoding("utf8").on("data", (d) => acp.feed(d));
child.on("exit", (code) => acp.close(`Hermes exited (${code})`));

const timer = setTimeout(() => {
  child.kill();
  httpServer.close();
  console.error("TIMEOUT waiting for real hermes acp\n", stderr.slice(-1000));
  process.exit(2);
}, 60_000);

try {
  const init = await acp.initialize();
  assert.ok(init.agentInfo, "hermes acp should return agentInfo");
  const hermesSession = await acp.newSession(homedir(), mcpServers);
  assert.equal(typeof hermesSession, "string");
  assert.ok(hermesSession.length > 0, "hermes acp session/new should return sessionId");
  console.log(
    `ok   real hermes -p copywriter acp session/new succeeded (${hermesSession}), HTTP MCP methods seen: ${JSON.stringify(seenHttpMethods)}`,
  );
} finally {
  clearTimeout(timer);
  child.kill();
  await new Promise((resolve) => httpServer.close(() => resolve()));
}

console.log("all passed");
process.exit(0);
