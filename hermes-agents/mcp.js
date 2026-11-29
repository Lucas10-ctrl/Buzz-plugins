// Browser/WebView-compatible MCP bridge between Buzz plugin tools
// (`ctx.agents.tools()`) and `hermes acp` over Buzz's loopback HTTP MCP server
// (`host.serveMcp`). Keep WebView-safe: no Node-only imports or globals.

/** Deterministic fingerprint of active plugin tools; empty when none exist. */
export function toolsFingerprint(tools) {
  if (!Array.isArray(tools) || !tools.length) return "";
  const canonical = JSON.stringify(
    tools
      .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  );
  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    hash = Math.imul(hash ^ canonical.charCodeAt(i), 0x01000193);
  }
  return `${tools.length}:${(hash >>> 0).toString(36)}`;
}

/** Pure WebView-safe Uint8Array/ArrayBuffer -> base64 encoder. */
export function toBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < view.length; i += 0x8000) {
    binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** Wraps Buzz's `AgentHandle` into the `BuzzClient` shape plugin tools expect. */
export function makeBuzzClient(agent, host) {
  const client = {
    key: agent.key,
    pubkey: agent.pubkey,
    owner: agent.owner,
    attention: agent.attention,
    query: (filters) => agent.query(filters),
    searchProfiles: (query, limit) => agent.searchProfiles?.(query, limit),
    publish: (event) => agent.publish(event),
    upload: (data, mime) =>
      agent.upload(typeof data === "string" ? data : toBase64(data), mime),
    media: (url) => agent.media(url),
    gitAuth: (owner, repo) => agent.gitAuth(owner, repo),
    read: async (path) => {
      if (typeof host?.readFile !== "function")
        throw new Error("This plugin cannot read local files");
      return host.readFile(path);
    },
    memories: async () => ({ entries: [], partial: false }),
    remember: (slug, body, after) =>
      agent.remember(slug, body, after).then(() => undefined),
    templates: async () =>
      typeof agent.templates === "function" ? agent.templates() : [],
    get tabs() {
      return typeof agent.tabs === "function" ? agent.tabs() : undefined;
    },
  };
  if (typeof agent.handoff === "function")
    client.handoff = (handoff) => agent.handoff(handoff);
  if (typeof agent.agentTypes === "function")
    client.agentTypes = () => agent.agentTypes();
  if (typeof agent.createAgent === "function")
    client.createAgent = (input) => agent.createAgent(input);
  if (typeof agent.updateAgent === "function")
    client.updateAgent = (input) => agent.updateAgent(input);
  return client;
}

/** Formats a Buzz `AddedTool` reply into MCP tool result content blocks. */
export function mcpContent(reply) {
  if (typeof reply === "string") return [{ type: "text", text: reply }];
  if (
    reply &&
    typeof reply === "object" &&
    typeof reply.data === "string" &&
    typeof reply.type === "string"
  ) {
    return [
      { type: "image", data: reply.data, mimeType: reply.type },
      ...(reply.text ? [{ type: "text", text: String(reply.text) }] : []),
    ];
  }
  return [{ type: "text", text: JSON.stringify(reply) }];
}

/** Handles one JSON-RPC MCP message. Returns `undefined` for notifications so
 * Buzz's loopback HTTP server replies 202 Accepted. */
export async function handleMcpMessage(message, { getTools, getContext } = {}) {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }
  const { id, method, params = {} } = message;
  if (id === undefined || id === null) return undefined;

  switch (method) {
    case "initialize":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "buzz-hermes", version: "1.0.0" },
          instructions:
            "Buzz plugin tools for this conversation (such as Docs, Canvas, Page Builder, Brand, and Creative Studio). Use them when asked to work in Buzz plugins or Creative Studio.",
        },
      };
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list": {
      const list = getTools?.() ?? [];
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: list.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
        },
      };
    }
    case "tools/call": {
      const name =
        typeof params?.name === "string"
          ? params.name
          : String(params?.name ?? "");
      const args = params?.arguments === undefined ? {} : params.arguments;
      if (typeof args !== "object" || args === null || Array.isArray(args)) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "arguments must be an object." }],
            isError: true,
          },
        };
      }
      const list = getTools?.() ?? [];
      const tool = list.find((item) => item.name === name);
      if (!tool) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
            isError: true,
          },
        };
      }
      const active = getContext?.();
      if (!active?.client) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "Buzz is not ready yet. Try again." }],
            isError: true,
          },
        };
      }
      try {
        const reply = await tool.call(active.client, active.context ?? {}, args);
        return {
          jsonrpc: "2.0",
          id,
          result: { content: mcpContent(reply) },
        };
      } catch (error) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: error instanceof Error ? error.message : String(error),
              },
            ],
            isError: true,
          },
        };
      }
    }
    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `No method ${String(method)}` },
      };
  }
}
