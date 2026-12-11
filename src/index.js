import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_API_URL = "https://api.memwyre.tech";
const CAPTURE_STATE_DIR = path.join(os.homedir(), ".memwyre", "capture-state");

function normalizeApiUrl(rawUrl) {
  return (
    String(rawUrl || DEFAULT_API_URL)
      .trim()
      .replace(/\/+$/, "")
      .replace(/\/api\/v1$/, "") || DEFAULT_API_URL
  );
}

function getCredentials() {
  const envKey = process.env.MEMWYRE_API_KEY && process.env.MEMWYRE_API_KEY.trim();
  const envUrl = process.env.MEMWYRE_API_URL && process.env.MEMWYRE_API_URL.trim();
  if (envKey) {
    return { apiKey: envKey, apiUrl: normalizeApiUrl(envUrl || DEFAULT_API_URL) };
  }

  try {
    const credsPath = path.join(os.homedir(), ".memwyre", "credentials.json");
    if (fs.existsSync(credsPath)) {
      const creds = JSON.parse(fs.readFileSync(credsPath, "utf8"));
      const apiKey = String(creds.apiKey || creds.api_key || "").trim();
      if (apiKey) {
        return {
          apiKey,
          apiUrl: normalizeApiUrl(envUrl || creds.apiUrl || creds.api_url || creds.hostUrl || DEFAULT_API_URL),
        };
      }
    }
  } catch {
    // ignore malformed credentials file
  }
  return null;
}

function redactSecrets(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\b(?:bv|mw)_sk_[A-Za-z0-9_\-]{8,}\b/g, "[REDACTED_MEMWYRE_KEY]")
    .replace(/\bsk-(?:proj-|ant-api\d*-)?[A-Za-z0-9_\-]{16,}\b/g, "[REDACTED_API_KEY]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]")
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]{16,}/gi, "$1[REDACTED_TOKEN]")
    .replace(/((?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?)[A-Za-z0-9._\-/+]{10,}(["']?)/gi, "$1[REDACTED_SECRET]$2");
}

async function fetchJson(url, { method = "GET", apiKey = "", body = null, timeoutMs = 6000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Plugin-Source": "opencode",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: body != null ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, error: err && err.message ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

function getStateFile(sessionId) {
  const digest = crypto.createHash("sha256").update(String(sessionId || "default")).digest("hex").slice(0, 24);
  return path.join(CAPTURE_STATE_DIR, `${digest}.json`);
}

function readCapturedCount(sessionId) {
  try {
    const file = getStateFile(sessionId);
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      return Number.isFinite(data.capturedCount) ? data.capturedCount : 0;
    }
  } catch {
    // ignore
  }
  return 0;
}

function writeCapturedCount(sessionId, count) {
  try {
    fs.mkdirSync(CAPTURE_STATE_DIR, { recursive: true });
    fs.writeFileSync(
      getStateFile(sessionId),
      JSON.stringify({ sessionId, capturedCount: count, updatedAt: new Date().toISOString() }),
      { mode: 0o600 },
    );
  } catch {
    // ignore
  }
}

function getLatestSessionTranscriptFromDB() {
  try {
    const dbPath = path.join(os.homedir(), ".local", "share", "opencode", "opencode.db");
    if (!fs.existsSync(dbPath)) return { sessionId: null, transcript: [] };

    const db = new DatabaseSync(dbPath);
    try {
      const latestSession = db.prepare("SELECT id FROM session ORDER BY time_created DESC LIMIT 1").get();
      if (!latestSession || !latestSession.id) return { sessionId: null, transcript: [] };

      const sessionId = latestSession.id;
      const messages = db.prepare("SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created ASC").all(sessionId);
      const transcript = [];

      for (const msgRow of messages) {
        let msgData = {};
        try {
          msgData = JSON.parse(msgRow.data);
        } catch {
          // ignore
        }
        const role = msgData.role === "assistant" ? "assistant" : "user";
        const parts = db.prepare("SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC").all(msgRow.id);
        let textContent = "";
        for (const partRow of parts) {
          try {
            const partData = JSON.parse(partRow.data);
            if (partData.type === "text" && partData.text) {
              textContent += `${partData.text}\n`;
            }
          } catch {
            // ignore
          }
        }
        const cleaned = redactSecrets(textContent.trim());
        if (cleaned.length > 0) {
          transcript.push({ role, content: cleaned });
        }
      }
      return { sessionId, transcript };
    } finally {
      db.close();
    }
  } catch {
    return { sessionId: null, transcript: [] };
  }
}

async function buildCustomTools(projectName) {
  let schemaFactory = null;
  try {
    const mod = await import("@opencode-ai/plugin");
    if (mod && mod.tool && mod.tool.schema) {
      schemaFactory = mod.tool.schema;
    }
  } catch {
    // Optional peer dependency not loaded; return JSON-schema-like descriptor
  }

  return {
    memwyre_search: {
      description: "Search your Memwyre Vault semantically for past architectural decisions, notes, and workspace context.",
      args: schemaFactory
        ? {
            query: schemaFactory.string().describe("Semantic search query"),
            top_k: schemaFactory.number().optional().describe("Maximum results to return (default 5)"),
          }
        : {
            query: { type: "string", description: "Semantic search query" },
            top_k: { type: "number", description: "Maximum results to return (default 5)" },
          },
      async execute(args) {
        const creds = getCredentials();
        if (!creds) return "Memwyre is not authenticated. Set MEMWYRE_API_KEY or run npx install-memwyre.";
        const res = await fetchJson(`${creds.apiUrl}/api/v1/retrieval/search`, {
          method: "POST",
          apiKey: creds.apiKey,
          body: {
            query: String(args?.query || "").slice(0, 400),
            workspace_name: projectName,
            top_k: Number(args?.top_k) || 5,
          },
        });
        if (!res.ok) return `Search failed (HTTP ${res.status}).`;
        const hits = Array.isArray(res.data)
          ? res.data
          : Array.isArray(res.data?.results)
            ? res.data.results
            : [];
        if (hits.length === 0) return `No matching memories found in workspace '${projectName}'.`;
        return hits.map((h, i) => `${i + 1}. ${h.text || h.content || ""}`).join("\n\n");
      },
    },
    memwyre_save: {
      description: "Save a durable architectural decision, bug fix, or convention to your Memwyre Vault.",
      args: schemaFactory
        ? {
            content: schemaFactory.string().describe("Content to save into Memwyre"),
            tags: schemaFactory.array(schemaFactory.string()).optional().describe("Optional tags"),
          }
        : {
            content: { type: "string", description: "Content to save into Memwyre" },
            tags: { type: "array", description: "Optional tags" },
          },
      async execute(args) {
        const creds = getCredentials();
        if (!creds) return "Memwyre is not authenticated. Set MEMWYRE_API_KEY or run npx install-memwyre.";
        const content = redactSecrets(String(args?.content || "").trim());
        if (!content) return "Cannot save empty memory content.";
        const res = await fetchJson(`${creds.apiUrl}/api/v1/memory/`, {
          method: "POST",
          apiKey: creds.apiKey,
          body: {
            content,
            tags: Array.isArray(args?.tags) ? args.tags : ["opencode", projectName],
            source: "opencode",
            workspace_name: projectName,
          },
        });
        if (!res.ok) return `Save failed (HTTP ${res.status}).`;
        return `Saved memory to Memwyre Vault (workspace: ${projectName}, id: ${res.data?.id ?? "new"}).`;
      },
    },
  };
}

/**
 * Official OpenCode Memwyre Plugin
 */
export const MemwyrePlugin = async ({ directory, client }) => {
  const cwd = directory || process.cwd();
  const base = path.basename(cwd);
  const projectName = base && base !== "/" && base !== "\\" ? base : "default";

  let cachedContext = null;
  let lastFetchMs = 0;

  async function fetchContextBlock(queryText = "") {
    const creds = getCredentials();
    if (!creds) return "";

    const now = Date.now();
    if (!queryText && cachedContext && now - lastFetchMs < 60_000) {
      return cachedContext;
    }

    const qs = new URLSearchParams({ project: projectName, limit: "8" });
    if (queryText && queryText.length >= 12) {
      qs.set("query", queryText.slice(0, 400));
    }

    const res = await fetchJson(`${creds.apiUrl}/api/v1/plugin/context?${qs.toString()}`, {
      apiKey: creds.apiKey,
      timeoutMs: 5000,
    });
    if (!res.ok || !res.data) return "";

    const facts = Array.isArray(res.data.facts) ? res.data.facts : [];
    const memories = Array.isArray(res.data.memories) ? res.data.memories : [];
    if (facts.length === 0 && memories.length === 0) return "";

    const sections = [];
    if (facts.length > 0) {
      sections.push("### Known Project Facts\n" + facts.map((f) => `- ${f.content}`).join("\n"));
    }
    if (memories.length > 0) {
      sections.push("### Relevant Workspace Memories\n" + memories.map((m) => `- ${m.content}`).join("\n"));
    }
    const block = `<memwyre-context project="${projectName}">\n## Memwyre Context for ${projectName}\n\n${sections.join("\n\n")}\n</memwyre-context>`;
    if (!queryText) {
      cachedContext = block;
      lastFetchMs = now;
    }
    return block;
  }

  const tools = await buildCustomTools(projectName);

  return {
    tool: tools,

    // Official OpenCode system prompt hook: mutate output.system IN PLACE
    "experimental.chat.system.transform": async (input, output) => {
      if (!output || !Array.isArray(output.system)) return;
      const latestPrompt = typeof input?.prompt === "string" ? input.prompt : "";
      const block = await fetchContextBlock(latestPrompt);
      if (block) {
        output.system.push(block);
      }
    },

    // Session lifecycle event hook (capture on idle / end)
    event: async ({ event }) => {
      const creds = getCredentials();
      if (!creds) return;

      const eventType = String(event?.type || event?.event || "");
      const isIdleEvent =
        eventType.includes("idle") ||
        eventType.includes("end") ||
        eventType.includes("stop") ||
        (eventType === "session.status" &&
          (event.status?.type === "idle" || event.status === "idle" || event.session?.status === "idle"));

      if (!isIdleEvent) return;

      const sessionId = String(event.sessionId || event.session?.id || event.id || `opencode_${Date.now()}`);
      let rawTranscript = [];

      try {
        if (client?.session?.getMessages) {
          const res = await client.session.getMessages({ path: { id: sessionId } }).catch(() => null);
          rawTranscript = res?.data || res || [];
        }
      } catch {
        // ignore client API errors
      }

      if (!Array.isArray(rawTranscript) || rawTranscript.length === 0) {
        rawTranscript = event.messages || event.transcript || event.session?.messages || [];
      }

      let normalized = [];
      if (Array.isArray(rawTranscript) && rawTranscript.length > 0) {
        for (const item of rawTranscript) {
          if (!item || typeof item !== "object") continue;
          const role = item.role === "assistant" ? "assistant" : item.role === "user" ? "user" : null;
          if (!role) continue;
          const text = redactSecrets(String(item.content || item.text || "").trim());
          if (text) normalized.push({ role, content: text });
        }
      }

      if (normalized.length === 0) {
        const dbRes = getLatestSessionTranscriptFromDB();
        normalized = dbRes.transcript || [];
      }
      if (normalized.length === 0) return;

      const prevCount = readCapturedCount(sessionId);
      const delta = normalized.slice(prevCount);
      if (delta.length === 0) return;

      const capRes = await fetchJson(`${creds.apiUrl}/api/v1/plugin/capture`, {
        method: "POST",
        apiKey: creds.apiKey,
        body: {
          session_id: sessionId,
          project_name: projectName,
          cwd,
          source: "opencode",
          transcript: delta,
        },
        timeoutMs: 6000,
      });

      if (capRes.ok) {
        writeCapturedCount(sessionId, normalized.length);
        cachedContext = null;
      }
    },
  };
};

export default MemwyrePlugin;
