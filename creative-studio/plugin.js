export const inject = ["react", "pages", "host", "agents", "settingsCards", "relay"];

const PLUGIN_ID = "lucas.creative-studio";
const WAKE_STORAGE_KEY = "lucas.creative-studio:wake-v1";
const MAX_UI_BASE64 = 48_000_000;
const MAX_UI_BYTES = 96_000_000;

const ICON =
  "data:image/svg+xml;base64," +
  "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSJjdXJyZW50Q29sb3IiIHN0cm9rZS13aWR0aD0iMS44IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiPjxyZWN0IHg9IjMiIHk9IjQiIHdpZHRoPSIxOCIgaGVpZ2h0PSIxNiIgcng9IjMiLz48cGF0aCBkPSJNMyA5LjVoMTgiLz48cGF0aCBkPSJNOSA5LjVWMjAiLz48cGF0aCBkPSJNMTMgMTMuNWg0Ii8+PHBhdGggZD0iTTEzIDE2LjVoMi41Ii8+PC9zdmc+";

function readWakeConfig() {
  const defaults = { enabled: false, agentKey: "", channelId: "" };
  try {
    const raw = localStorage.getItem(WAKE_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return defaults;
    return {
      enabled: parsed.enabled === true,
      agentKey: typeof parsed.agentKey === "string" ? parsed.agentKey : "",
      channelId: typeof parsed.channelId === "string" ? parsed.channelId : "",
    };
  } catch {
    return defaults;
  }
}

function saveWakeConfig(config) {
  try {
    localStorage.setItem(WAKE_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore restricted storage.
  }
}

function listAgents(agentsService) {
  try {
    const snap = agentsService?.snapshot?.() ?? {};
    const raw =
      Array.isArray(snap.running) && snap.running.length
        ? snap.running
        : Array.isArray(snap.agents)
          ? snap.agents
          : [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const id = item.key ?? item.pubkey;
      if (typeof id !== "string" || !id || seen.has(id)) continue;
      seen.add(id);
      const label = item.name ?? item.displayName ?? item.handle ?? id;
      out.push({ id, label: String(label) });
    }
    return out;
  } catch {
    return [];
  }
}

function listRelayChannels(relayService) {
  try {
    const snap = relayService?.snapshot?.() ?? {};
    const candidates = [
      snap.channels,
      snap.session?.channels,
      snap.session?.channelDetails,
    ];
    const seen = new Set();
    const out = [];
    for (const src of candidates) {
      const entries = src instanceof Map
        ? Array.from(src.entries()).map(([id, value]) => ({ id, value }))
        : Array.isArray(src)
          ? src.map((value) => ({ id: value?.id ?? value?.channelId, value }))
          : src && typeof src === "object"
            ? Object.entries(src).map(([id, value]) => ({ id, value }))
            : [];
      for (const entry of entries) {
        const id = entry.value?.id ?? entry.value?.channelId ?? entry.id;
        if (typeof id !== "string" || !id || seen.has(id)) continue;
        seen.add(id);
        const name = entry.value?.name ?? entry.value?.title ?? entry.value?.label ?? id;
        out.push({ id, label: String(name) });
      }
    }
    return out;
  } catch {
    return [];
  }
}

class StudioBridge {
  constructor(host, getPresenceOptions) {
    this.host = host;
    this.getPresenceOptions = getPresenceOptions;
    this.proc = null;
    this.disposed = false;
    this.buffer = "";
    this.stderr = "";
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.studioSubscribers = new Set();
    this.agentRequestListeners = new Set();
    this.readyWaiters = [];
    this.restarts = 0;
    this.restartTimer = null;
    this.sseLive = false;
    this.state = { status: "starting", port: 0, mediaToken: "", root: "", error: "" };

    this.hostAdapter = {
      get port() {
        return 0;
      },
      get mediaToken() {
        return "";
      },
      request: (method, path, body, tab) => this.call("http", { method, path, body, tab }),
      importProject: (bodyBase64, tab) =>
        this.call("http_binary", {
          method: "POST",
          path: "/api/projects/import",
          contentType: "application/zip",
          bodyBase64,
          tab,
        }),
      fetchAsset: (path) => this.call("asset", { path }),
      download: (path, suggestedName) => this.call("download", { path, suggestedName }),
      subscribe: (onEvent, onStatus) => {
        const sub = { onEvent, onStatus };
        this.studioSubscribers.add(sub);
        try {
          onStatus(this.sseLive);
        } catch {
          // Ignore subscriber error.
        }
        return () => {
          this.studioSubscribers.delete(sub);
        };
      },
    };

    const self = this;
    Object.defineProperties(this.hostAdapter, {
      port: {
        enumerable: true,
        get() {
          return self.state.port;
        },
      },
      mediaToken: {
        enumerable: true,
        get() {
          return self.state.mediaToken;
        },
      },
    });
  }

  getState() {
    return this.state;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onAgentRequest(listener) {
    this.agentRequestListeners.add(listener);
    return () => {
      this.agentRequestListeners.delete(listener);
    };
  }

  setState(next) {
    this.state = next;
    for (const listener of this.listeners) {
      try {
        listener(next);
      } catch (err) {
        console.warn(`[${PLUGIN_ID}] bridge listener error`, err);
      }
    }
    if (next.status === "ready") {
      for (const waiter of this.readyWaiters.splice(0)) waiter.resolve();
    } else if (next.status === "error") {
      const error = new Error(next.error || "Creative Studio bridge failed");
      for (const waiter of this.readyWaiters.splice(0)) waiter.reject(error);
    }
  }

  async start() {
    if (this.disposed) return;
    if (typeof this.host?.spawn !== "function") {
      this.setState({
        status: "error",
        port: 0,
        mediaToken: "",
        root: "",
        error: "Creative Studio requires Buzz Desktop host process support.",
      });
      return;
    }
    this.buffer = "";
    this.stderr = "";
    this.sseLive = false;
    this.setState({ status: "starting", port: 0, mediaToken: "", root: "", error: "" });
    try {
      const proc = await this.host.spawn("studio-bridge", {
        cwd: "~",
        onStdout: (chunk) => this.feed(chunk),
        onStderr: (chunk) => {
          this.stderr = (this.stderr + chunk).slice(-4000);
        },
      });
      if (this.disposed) {
        void proc?.kill?.();
        return;
      }
      this.proc = proc;
      void proc.exited.then((code) => this.onExit(proc, code));
    } catch (err) {
      this.setState({
        status: "error",
        port: 0,
        mediaToken: "",
        root: "",
        error: `Could not start Creative Studio bridge: ${String(err?.message ?? err)}`,
      });
    }
  }

  onExit(proc, code) {
    if (this.proc !== proc) return;
    this.proc = null;
    this.sseLive = false;
    this.notifySseStatus(false);
    for (const item of this.pending.values()) {
      item.reject(new Error("Creative Studio bridge stopped"));
    }
    this.pending.clear();
    if (this.disposed) return;

    const tail = this.stderr.trim().split("\n").filter(Boolean).slice(-2).join(" ");
    if (this.restarts >= 5) {
      this.setState({
        status: "error",
        port: 0,
        mediaToken: "",
        root: "",
        error: `Creative Studio bridge exited (${code ?? "signal"}). ${tail}`.trim(),
      });
      return;
    }
    this.restarts += 1;
    const delay = Math.min(1000 * 2 ** this.restarts, 15000);
    this.setState({ status: "starting", port: 0, mediaToken: "", root: "", error: "" });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.start();
    }, delay);
  }

  async restart() {
    this.restarts = 0;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const prev = this.proc;
    this.proc = null;
    for (const item of this.pending.values()) {
      item.reject(new Error("Creative Studio bridge restarting"));
    }
    this.pending.clear();
    if (prev) {
      void prev.kill?.();
      await prev.exited.catch(() => {});
    }
    await this.start();
  }

  stop() {
    this.disposed = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    for (const waiter of this.readyWaiters.splice(0)) {
      waiter.reject(new Error("Creative Studio plugin stopped"));
    }
    for (const item of this.pending.values()) {
      item.reject(new Error("Creative Studio plugin stopped"));
    }
    this.pending.clear();
    this.listeners.clear();
    this.studioSubscribers.clear();
    this.agentRequestListeners.clear();
    const proc = this.proc;
    this.proc = null;
    void proc?.kill?.();
  }

  notifySseStatus(live) {
    this.sseLive = Boolean(live);
    for (const sub of this.studioSubscribers) {
      try {
        sub.onStatus?.(this.sseLive);
      } catch {
        // Ignore subscriber error.
      }
    }
  }

  feed(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.value);
        else entry.reject(new Error(msg.error || "Creative Studio bridge call failed"));
        continue;
      }
      if (msg.event === "ready") {
        this.restarts = 0;
        this.setState({
          status: "ready",
          port: Number(msg.port ?? 0),
          mediaToken: String(msg.mediaToken ?? ""),
          root: String(msg.root ?? ""),
          error: "",
        });
        const presence = this.getPresenceOptions?.();
        if (presence?.enabled) {
          void this.call("agent_presence", {
            enabled: true,
            label: presence.label || "Buzz",
            harness: presence.harness || "buzz",
          }).catch(() => {});
        }
      } else if (msg.event === "sse_status") {
        this.notifySseStatus(Boolean(msg.live));
      } else if (msg.event === "studio") {
        for (const sub of this.studioSubscribers) {
          try {
            sub.onEvent?.(msg.data);
          } catch {
            // Ignore subscriber error.
          }
        }
      } else if (msg.event === "agent_request") {
        for (const listener of this.agentRequestListeners) {
          try {
            listener(msg.data);
          } catch {
            // Ignore listener error.
          }
        }
      }
    }
  }

  ready() {
    if (this.state.status === "ready") return Promise.resolve();
    if (this.state.status === "error") {
      return Promise.reject(new Error(this.state.error || "Creative Studio bridge failed"));
    }
    return new Promise((resolve, reject) => {
      this.readyWaiters.push({ resolve, reject });
    });
  }

  async call(op, payload = {}) {
    await this.ready();
    if (this.disposed || !this.proc) {
      throw new Error("Creative Studio bridge is not running");
    }
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    try {
      await this.proc.write(`${JSON.stringify({ id, op, ...payload })}\n`);
    } catch (err) {
      this.pending.delete(id);
      throw err;
    }
    return promise;
  }
}

class UiLoader {
  constructor(host, react) {
    this.host = host;
    this.react = react;
    this.disposed = false;
    this.inFlight = null;
    this.activeProc = null;
    this.styleEl = null;
    this.listeners = new Set();
    this.state = { status: "idle", Root: null, error: "" };
  }

  getState() {
    return this.state;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setState(next) {
    this.state = next;
    for (const listener of this.listeners) {
      try {
        listener(next);
      } catch (err) {
        console.warn(`[${PLUGIN_ID}] ui listener error`, err);
      }
    }
  }

  mountStyle(css) {
    if (this.disposed || typeof document === "undefined" || !document.head) return;
    if (!this.styleEl) {
      const sheet = document.createElement("style");
      sheet.dataset.creativeStudio = PLUGIN_ID;
      document.head.append(sheet);
      this.styleEl = sheet;
    }
    this.styleEl.textContent = css;
  }

  load() {
    if (this.disposed) return Promise.resolve(this.state);
    if (this.state.status === "ready") return Promise.resolve(this.state);
    if (this.inFlight) return this.inFlight;

    this.inFlight = (async () => {
      if (typeof this.host?.spawn !== "function") {
        this.setState({
          status: "error",
          Root: null,
          error: "Creative Studio requires Buzz Desktop host process support.",
        });
        return this.state;
      }

      this.setState({ status: "loading", Root: null, error: "" });
      let encoded = "";
      let stderr = "";
      let boundError = null;

      try {
        const proc = await this.host.spawn("studio-ui", {
          cwd: "~",
          onStdout: (chunk) => {
            if (encoded.length + chunk.length > MAX_UI_BASE64) {
              boundError = new Error("Creative Studio UI bundle exceeds declared bound.");
              void proc?.kill?.();
              return;
            }
            encoded += chunk;
          },
          onStderr: (chunk) => {
            stderr = (stderr + chunk).slice(-2000);
          },
        });
        if (this.disposed) {
          void proc?.kill?.();
          return this.state;
        }
        this.activeProc = proc;
        const code = await proc.exited;
        if (this.activeProc === proc) this.activeProc = null;
        if (this.disposed) return this.state;
        if (boundError) throw boundError;
        if (code !== 0) {
          throw new Error(stderr.trim() || `studio-ui exited with status ${code}`);
        }

        const clean = encoded.replace(/\s+/g, "");
        encoded = "";
        if (!clean || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) {
          throw new Error("Creative Studio UI payload is not valid base64.");
        }
        const raw = atob(clean);
        const bytes = Uint8Array.from(raw, (ch) => ch.charCodeAt(0));
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
        const reader = stream.getReader();
        const chunks = [];
        let total = 0;
        try {
          while (true) {
            const next = await reader.read();
            if (next.done) break;
            total += next.value.byteLength;
            if (total > MAX_UI_BYTES) {
              throw new Error("Creative Studio UI expands beyond declared bound.");
            }
            chunks.push(next.value);
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
        if (this.disposed) return this.state;

        const blobUrl = URL.createObjectURL(new Blob(chunks, { type: "text/javascript" }));
        let mod;
        try {
          mod = await import(/* @vite-ignore */ blobUrl);
        } finally {
          URL.revokeObjectURL(blobUrl);
        }
        if (this.disposed) return this.state;

        const mounted = mod.createStudioMount(this.react);
        if (!mounted || typeof mounted.StudioBuzzRoot !== "function") {
          throw new Error("Creative Studio UI module did not export StudioBuzzRoot.");
        }
        this.mountStyle(String(mounted.css ?? ""));
        this.setState({ status: "ready", Root: mounted.StudioBuzzRoot, error: "" });
        return this.state;
      } catch (err) {
        if (!this.disposed) {
          this.setState({
            status: "error",
            Root: null,
            error: String(err?.message ?? err),
          });
        }
        return this.state;
      } finally {
        this.inFlight = null;
      }
    })();

    return this.inFlight;
  }

  reload() {
    this.setState({ status: "idle", Root: null, error: "" });
    return this.load();
  }

  dispose() {
    this.disposed = true;
    const proc = this.activeProc;
    this.activeProc = null;
    void proc?.kill?.();
    if (this.styleEl) {
      this.styleEl.remove();
      this.styleEl = null;
    }
    this.listeners.clear();
  }
}

export function apply(ctx) {
  const React = ctx.react;
  if (typeof React?.useEffectEvent !== "function") {
    throw new Error("Creative Studio requires a current Buzz build with React 19.2 or newer.");
  }
  const h = React.createElement;
  const { Component, useEffect, useState } = React;

  let wakeConfig = readWakeConfig();
  let wakeStatus = { text: "", at: "" };
  const wakeListeners = new Set();
  const routingListeners = new Set();
  const seenRequests = new Set();

  const resolveAgentLabel = (key) => {
    if (!key) return "Buzz";
    const found = listAgents(ctx.agents).find((a) => a.id === key);
    return found?.label || "Buzz";
  };

  const resolveChannelLabel = (channelId) => {
    if (!channelId) return "";
    const found = listRelayChannels(ctx.relay).find((c) => c.id === channelId);
    return found?.label || channelId;
  };

  const buildRoutingSnapshot = () => ({
    enabled: Boolean(wakeConfig.enabled),
    agentKey: wakeConfig.agentKey,
    agentLabel: resolveAgentLabel(wakeConfig.agentKey),
    channelId: wakeConfig.channelId,
    channelLabel: resolveChannelLabel(wakeConfig.channelId),
    statusText: wakeStatus.text,
    statusAt: wakeStatus.at,
    agents: listAgents(ctx.agents),
    channels: listRelayChannels(ctx.relay),
  });

  let lastPresenceKey = "";
  const notifyWake = () => {
    const snap = { config: wakeConfig, status: wakeStatus };
    for (const listener of wakeListeners) {
      try {
        listener(snap);
      } catch {
        // Ignore subscriber error.
      }
    }
    const routingSnap = buildRoutingSnapshot();
    for (const listener of routingListeners) {
      try {
        listener(routingSnap);
      } catch {
        // Ignore subscriber error.
      }
    }
  };

  const bridge = new StudioBridge(ctx.host, () => ({
    enabled: wakeConfig.enabled,
    label: resolveAgentLabel(wakeConfig.agentKey),
    harness: "buzz",
  }));
  const uiLoader = new UiLoader(ctx.host, React);

  bridge.hostAdapter.agentRouting = {
    getState: buildRoutingSnapshot,
    subscribe: (listener) => {
      routingListeners.add(listener);
      return () => {
        routingListeners.delete(listener);
      };
    },
    update: (patch) => updateWakeConfig(patch),
  };

  const syncPresence = (force = false) => {
    const label = resolveAgentLabel(wakeConfig.agentKey);
    const key = `${wakeConfig.enabled}:${label}`;
    if (!force && key === lastPresenceKey) return;
    lastPresenceKey = key;
    if (bridge.getState().status === "ready") {
      void bridge.call("agent_presence", {
        enabled: Boolean(wakeConfig.enabled),
        label,
        harness: "buzz",
      }).catch(() => {});
    }
  };

  const updateWakeConfig = (patch) => {
    if (!patch || typeof patch !== "object") return;
    const prevEnabled = wakeConfig.enabled;
    const prevKey = wakeConfig.agentKey;
    wakeConfig = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : wakeConfig.enabled,
      agentKey: typeof patch.agentKey === "string" ? patch.agentKey : wakeConfig.agentKey,
      channelId: typeof patch.channelId === "string" ? patch.channelId : wakeConfig.channelId,
    };
    saveWakeConfig(wakeConfig);
    if (prevEnabled !== wakeConfig.enabled || prevKey !== wakeConfig.agentKey) {
      syncPresence(true);
    }
    notifyWake();
  };

  const offWake = bridge.onAgentRequest(async (req) => {
    if (!wakeConfig.enabled || !wakeConfig.agentKey || !wakeConfig.channelId) return;
    if (!req || typeof req.id !== "string" || seenRequests.has(req.id)) return;
    seenRequests.add(req.id);
    if (seenRequests.size > 500) {
      const oldest = seenRequests.values().next().value;
      if (oldest) seenRequests.delete(oldest);
    }

    const wakeText = [
      `Creative Studio request (${req.id}) for project "${req.projectId ?? ""}":`,
      "",
      String(req.text ?? "").trim(),
      "",
      `Call claim_request first (via creative_studio_call with tool "claim_request" and input ${JSON.stringify({ request_id: req.id })}, or directly if creative-studio MCP is loaded).`,
      "Discover tools and workflows with creative_studio_tools and execute with creative_studio_call (or direct creative-studio MCP tools).",
      `When done, call finish_request with input ${JSON.stringify({ request_id: req.id, summary: "<one-line summary>" })}.`,
    ].join("\n");

    try {
      await ctx.agents.wake(wakeConfig.agentKey, {
        channel: wakeConfig.channelId,
        topLevel: true,
        text: wakeText,
      });
      wakeStatus = {
        text: `Woke ${resolveAgentLabel(wakeConfig.agentKey)} for request ${req.id.slice(0, 8)}`,
        at: new Date().toLocaleTimeString(),
      };
    } catch (err) {
      wakeStatus = {
        text: `Wake failed: ${String(err?.message ?? err)}`,
        at: new Date().toLocaleTimeString(),
      };
    }
    notifyWake();
  });

  ctx.effect(() => {
    lastPresenceKey = `${wakeConfig.enabled}:${resolveAgentLabel(wakeConfig.agentKey)}`;
    const offAgents = ctx.agents?.subscribe?.(() => {
      if (wakeConfig.enabled) syncPresence(false);
      notifyWake();
    });
    const offRelay = ctx.relay?.subscribe?.(() => notifyWake());
    void bridge.start();
    void uiLoader.load();
    return () => {
      offAgents?.();
      offRelay?.();
      offWake();
      bridge.stop();
      uiLoader.dispose();
    };
  });

  class StudioErrorBoundary extends Component {
    constructor(props) {
      super(props);
      this.state = { error: null };
    }

    static getDerivedStateFromError(error) {
      return { error };
    }

    render() {
      if (this.state.error) {
        return h(
          "section",
          { className: "ui-card", style: { padding: "var(--space-panel-inset, 16px)", margin: "16px", display: "grid", gap: "10px" } },
          h("h2", { style: { margin: 0 } }, "Creative Studio encountered a rendering error"),
          h("p", { style: { margin: 0, color: "var(--text-secondary, inherit)" } }, String(this.state.error?.message ?? this.state.error)),
          h(
            "div",
            null,
            h(
              "button",
              {
                type: "button",
                onClick: () => {
                  this.setState({ error: null });
                  this.props.onRetry?.();
                },
              },
              "Reload Creative Studio",
            ),
          ),
        );
      }
      return this.props.children;
    }
  }

  function HostButton({ label, onClick, variant = "subtle", disabled = false }) {
    const ui = ctx.reflect?.get?.("ui");
    if (ui?.Button) {
      return h(ui.Button, { type: "button", variant, size: "sm", disabled, onClick }, label);
    }
    return h(
      "button",
      {
        type: "button",
        disabled,
        onClick,
        style: {
          padding: "6px 12px",
          borderRadius: "6px",
          border: "1px solid var(--border-standard, currentColor)",
          background: variant === "prominent" ? "var(--accent-9, currentColor)" : "transparent",
          color: "inherit",
          cursor: disabled ? "default" : "pointer",
        },
      },
      label,
    );
  }

  function CreativeStudioPage() {
    const [bridgeState, setBridgeState] = useState(() => bridge.getState());
    const [uiState, setUiState] = useState(() => uiLoader.getState());

    useEffect(() => {
      setBridgeState(bridge.getState());
      setUiState(uiLoader.getState());
      const offBridge = bridge.subscribe(setBridgeState);
      const offUi = uiLoader.subscribe(setUiState);
      return () => {
        offBridge();
        offUi();
      };
    }, []);

    if (bridgeState.status === "error" || uiState.status === "error") {
      const errorText = bridgeState.status === "error" ? bridgeState.error : uiState.error;
      const missingBundle = /build:buzz|not built yet/i.test(errorText);
      return h(
        "div",
        { style: { width: "100%", padding: "var(--space-panel-inset, 20px)", boxSizing: "border-box" } },
        h(
          "section",
          { className: "ui-card", style: { padding: "var(--space-panel-inset, 20px)", display: "grid", gap: "10px", maxWidth: "680px" } },
          h("h2", { style: { margin: 0 } }, "Creative Studio could not start"),
          h("p", { style: { margin: 0, color: "var(--text-secondary, inherit)" } }, errorText),
          missingBundle
            ? h(
                "p",
                { style: { margin: 0, fontFamily: "monospace", fontSize: "12px" } },
                "Run `pnpm run build:buzz` inside your creative-studio checkout, then click Retry.",
              )
            : null,
          h(
            "div",
            { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
            h(HostButton, {
              label: "Retry",
              variant: "prominent",
              onClick: () => {
                if (bridge.getState().status !== "ready") void bridge.restart();
                if (uiLoader.getState().status !== "ready") void uiLoader.reload();
              },
            }),
          ),
        ),
      );
    }

    if (bridgeState.status !== "ready" || uiState.status !== "ready" || !uiState.Root) {
      return h(
        "div",
        { style: { width: "100%", padding: "var(--space-panel-inset, 20px)", boxSizing: "border-box" } },
        h(
          "section",
          { className: "ui-card", style: { padding: "var(--space-panel-inset, 20px)", display: "grid", gap: "6px", maxWidth: "520px" } },
          h("h2", { style: { margin: 0 } }, "Starting Creative Studio…"),
          h(
            "p",
            { style: { margin: 0, color: "var(--text-secondary, inherit)" } },
            bridgeState.status !== "ready" ? "Connecting stdio bridge and local server…" : "Loading Creative Studio interface…",
          ),
        ),
      );
    }

    const StudioBuzzRoot = uiState.Root;
    return h(
      "div",
      {
        style: {
          width: "100%",
          height: "100%",
          maxHeight: "100%",
          minHeight: 0,
          minWidth: 0,
          display: "flex",
          flexDirection: "column",
          flex: "1 1 0",
          overflow: "hidden",
        },
      },
      h(
        StudioErrorBoundary,
        {
          onRetry: () => {
            void uiLoader.reload();
          },
        },
        h(StudioBuzzRoot, { host: bridge.hostAdapter }),
      ),
    );
  }

  function CreativeStudioSettings() {
    const ui = ctx.reflect?.get?.("ui");
    const [bridgeState, setBridgeState] = useState(() => bridge.getState());
    const [uiState, setUiState] = useState(() => uiLoader.getState());
    const [wakeSnap, setWakeSnap] = useState(() => ({ config: wakeConfig, status: wakeStatus }));
    const [agentOptions, setAgentOptions] = useState(() => listAgents(ctx.agents));
    const [channelOptions, setChannelOptions] = useState(() => listRelayChannels(ctx.relay));

    useEffect(() => {
      const offBridge = bridge.subscribe(setBridgeState);
      const offUi = uiLoader.subscribe(setUiState);
      const wakeListener = (next) => setWakeSnap(next);
      wakeListeners.add(wakeListener);
      const offAgents = ctx.agents?.subscribe?.(() => setAgentOptions(listAgents(ctx.agents)));
      const offRelay = ctx.relay?.subscribe?.(() => setChannelOptions(listRelayChannels(ctx.relay)));
      return () => {
        offBridge();
        offUi();
        wakeListeners.delete(wakeListener);
        offAgents?.();
        offRelay?.();
      };
    }, []);

    const { config, status } = wakeSnap;
    const selectStyle = {
      width: "100%",
      padding: "6px 8px",
      borderRadius: "6px",
      border: "1px solid var(--border-standard, rgba(128,128,128,0.35))",
      background: "var(--surface-popover, transparent)",
      color: "inherit",
    };

    return h(
      "div",
      { style: { display: "grid", gap: "16px", width: "100%" } },
      h(
        "section",
        { className: "ui-card", style: { padding: "var(--space-panel-inset, 16px)", display: "grid", gap: "10px" } },
        h("h3", { style: { margin: 0 } }, "Runtime"),
        h(
          "div",
          { style: { fontSize: "13px", color: "var(--text-secondary, inherit)", display: "grid", gap: "4px" } },
          h("div", null, `Bridge: ${bridgeState.status}${bridgeState.port ? ` (127.0.0.1:${bridgeState.port})` : ""}`),
          h("div", null, `UI bundle: ${uiState.status}`),
          bridgeState.error ? h("div", null, `Bridge error: ${bridgeState.error}`) : null,
          uiState.error ? h("div", null, `UI error: ${uiState.error}`) : null,
        ),
        h(
          "div",
          { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
          h(HostButton, { label: "Restart bridge", onClick: () => void bridge.restart() }),
          h(HostButton, { label: "Reload UI", onClick: () => void uiLoader.reload() }),
        ),
      ),
      h(
        "section",
        { className: "ui-card", style: { padding: "var(--space-panel-inset, 16px)", display: "grid", gap: "12px" } },
        h("h3", { style: { margin: 0 } }, "Send-to-Agent routing"),
        h(
          "p",
          { style: { margin: 0, fontSize: "13px", color: "var(--text-secondary, inherit)" } },
          "When enabled, requests inside Creative Studio (Send, Rewrite, Plan the video) automatically wake your chosen Buzz agent (Hermes, Antigravity, Claude, Codex, or Goose) in a channel. You can also configure this inside Creative Studio's header pill.",
        ),
        ui?.Switch
          ? h(ui.Switch, {
              checked: config.enabled,
              label: "Wake Buzz agent on Studio requests",
              onCheckedChange: (checked) => updateWakeConfig({ enabled: Boolean(checked) }),
            })
          : h(
              "label",
              { style: { display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" } },
              h("input", {
                type: "checkbox",
                checked: config.enabled,
                onChange: (e) => updateWakeConfig({ enabled: e.target.checked }),
              }),
              "Wake Buzz agent on Studio requests",
            ),
        h(
          "div",
          { style: { display: "grid", gap: "6px" } },
          h("label", { style: { fontSize: "13px", fontWeight: 500 } }, "Target Buzz agent"),
          agentOptions.length
            ? h(
                "select",
                {
                  value: agentOptions.some((a) => a.id === config.agentKey) ? config.agentKey : "",
                  onChange: (e) => {
                    if (e.target.value) updateWakeConfig({ agentKey: e.target.value });
                  },
                  style: selectStyle,
                },
                h("option", { value: "" }, "Select a local agent…"),
                ...agentOptions.map((agent) =>
                  h("option", { key: agent.id, value: agent.id }, `${agent.label} (${agent.id.slice(0, 10)})`),
                ),
              )
            : null,
          ui?.Input
            ? h(ui.Input, {
                value: config.agentKey,
                placeholder: "Agent key or pubkey",
                "aria-label": "Target Buzz agent key",
                onValueChange: (value) => updateWakeConfig({ agentKey: value }),
              })
            : h("input", {
                type: "text",
                value: config.agentKey,
                placeholder: "Agent key or pubkey",
                onChange: (e) => updateWakeConfig({ agentKey: e.target.value }),
                style: selectStyle,
              }),
        ),
        h(
          "div",
          { style: { display: "grid", gap: "6px" } },
          h("label", { style: { fontSize: "13px", fontWeight: 500 } }, "Target channel ID"),
          channelOptions.length
            ? h(
                "select",
                {
                  value: channelOptions.some((c) => c.id === config.channelId) ? config.channelId : "",
                  onChange: (e) => {
                    if (e.target.value) updateWakeConfig({ channelId: e.target.value });
                  },
                  style: selectStyle,
                },
                h("option", { value: "" }, "Select a channel…"),
                ...channelOptions.map((ch) =>
                  h("option", { key: ch.id, value: ch.id }, `${ch.label} (${ch.id.slice(0, 10)})`),
                ),
              )
            : null,
          ui?.Input
            ? h(ui.Input, {
                value: config.channelId,
                placeholder: "Channel ID (e.g. Solo channel or 64-hex channel ID)",
                "aria-label": "Target channel ID",
                onValueChange: (value) => updateWakeConfig({ channelId: value }),
              })
            : h("input", {
                type: "text",
                value: config.channelId,
                placeholder: "Channel ID (e.g. Solo channel or 64-hex channel ID)",
                onChange: (e) => updateWakeConfig({ channelId: e.target.value }),
                style: selectStyle,
              }),
        ),
        status.text
          ? h("div", { style: { fontSize: "12px", color: "var(--text-secondary, inherit)" } }, `${status.at ? `${status.at} — ` : ""}${status.text}`)
          : null,
      ),
    );
  }

  ctx.pages.register({
    id: "main",
    title: "Creative Studio",
    primary: true,
    placement: "dock",
    layout: "workspace",
    icon: ICON,
    component: CreativeStudioPage,
  });

  ctx.settingsCards.register({
    id: "creative-studio",
    title: "Creative Studio",
    group: "App",
    component: CreativeStudioSettings,
  });

  ctx.agents.addTool({
    name: "creative_studio_tools",
    description:
      "List Creative Studio MCP tools and workflows, or inspect one tool's full inputSchema. Call before creative_studio_call.",
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description: "Optional keyword filter for tool names and descriptions.",
        },
        tool: {
          type: "string",
          description: "Exact tool name to inspect its full description and inputSchema.",
        },
      },
    },
    call: async (client, _context, args) => {
      client?.signal?.throwIfAborted?.();
      const payload = {};
      if (typeof args?.filter === "string" && args.filter.trim()) payload.filter = args.filter.trim();
      if (typeof args?.tool === "string" && args.tool.trim()) payload.tool = args.tool.trim();
      const res = await bridge.call("mcp_list", payload);
      return JSON.stringify(res, null, 2);
    },
  });

  ctx.agents.addTool({
    name: "creative_studio_call",
    description: "Run any Creative Studio MCP tool by exact name and JSON input object.",
    inputSchema: {
      type: "object",
      required: ["tool"],
      properties: {
        tool: {
          type: "string",
          description: "Exact Creative Studio MCP tool name from creative_studio_tools.",
        },
        input: {
          type: "object",
          description: "JSON arguments object matching the tool's inputSchema.",
        },
      },
    },
    call: async (client, _context, args) => {
      client?.signal?.throwIfAborted?.();
      if (typeof args?.tool !== "string" || !args.tool.trim()) {
        throw new Error("tool is required");
      }
      const res = await bridge.call("mcp_call", {
        tool: args.tool.trim(),
        input: args?.input && typeof args.input === "object" && !Array.isArray(args.input) ? args.input : {},
      });
      if (res?.isError) {
        throw new Error(res.text || "Creative Studio tool failed");
      }
      return String(res?.text ?? "");
    },
  });

  ctx.agents.addInstructions({
    id: "creative-studio",
    text:
      "Creative Studio is available via creative_studio_tools (discover tools/workflows) and creative_studio_call (run them), or direct creative-studio MCP tools when configured. Always match one project per brand, read a page before editing with its revision, and if woken by a Creative Studio request call claim_request first and finish_request with a one-line summary when done.",
  });
}
