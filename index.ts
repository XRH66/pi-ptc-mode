// starter-slice1/extensions/ptc-mode/index.ts
// Real 3-tier PTC (Programmatic Tool Calling) controller backed by Pi 1.10+ built-in `codemode` extension.
// Controlled via `/ptc [off|hybrid|only|status]` (zero LLM token cost, silent, persisted to ~/.pi/agent/settings.json & session branch).
//
// Batch 8: switching modes never changes the active tool list or the system prompt, so the cached prefix
// stays intact. `codemode` stays active whenever it is registered; `off` blocks calls to it at
// `tool_call`, and `only` appends a request-only hint through `context` (never written to the session log).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type PtcMode = "off" | "hybrid" | "only";

const ENTRY_TYPE = "xh_ptc_mode";
const CODEMODE_TOOL = "codemode";
const SETTINGS_PATH = path.join(os.homedir(), ".pi", "agent", "settings.json");

const MODE_LABELS: Record<PtcMode, string> = {
  off: "标准模式",
  hybrid: "混合 PTC",
  only: "纯 PTC",
};

const OFF_BLOCK_REASON = "PTC mode is off; use the regular tools directly.";
const ONLY_HINT =
  "[PTC_ONLY] Prefer batching multi-step file search, bulk edits, MCP and terminal orchestration into a single codemode call.";

// Remember the hint decision made for each user message (by timestamp, or by original text when the
// timestamp is missing) so the same message keeps the same hint on every request in its turn.
const MAX_MESSAGE_ANCHORS = 1000;

export interface PtcModeOptions {
  /** Override the settings file location (defaults to ~/.pi/agent/settings.json). */
  settingsPath?: string;
}

interface MessageAnchor {
  timestamp: number | null;
  text: string;
  /** Hint appended to this message, or null when the message was first seen outside `only`. */
  hint: string | null;
}

function normalizeMode(raw: unknown): PtcMode | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "off" || v === "standard" || v === "none") return "off";
  if (v === "hybrid" || v === "on" || v === "mixed") return "hybrid";
  if (v === "only" || v === "pure" || v === "ptc") return "only";
  return null;
}

function readSettingsFile(settingsPath: string): Record<string, unknown> {
  try {
    if (!fs.existsSync(settingsPath)) return {};
    const parsed: unknown = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeSettingsCodemodeMode(mode: PtcMode, settingsPath: string): void {
  try {
    const settings = readSettingsFile(settingsPath);
    const existing =
      settings.codemode && typeof settings.codemode === "object" && !Array.isArray(settings.codemode)
        ? { ...(settings.codemode as Record<string, unknown>) }
        : {};
    existing.mode = mode === "only" ? "only" : "on";
    settings.codemode = existing;
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
  } catch {
    /* Persist failure should never break live session switching */
  }
}

function readInitialModeFromSettings(pi: ExtensionAPI, settingsPath: string): PtcMode {
  // A registered codemode is kept active in every mode, so availability depends on registration.
  const registered = new Set(pi.getAllTools().map((tool) => tool.name));
  if (!registered.has(CODEMODE_TOOL)) return "off";
  const settings = readSettingsFile(settingsPath);
  const cm = settings.codemode as Record<string, unknown> | undefined;
  return cm?.mode === "only" ? "only" : "hybrid";
}

function messageTimestamp(message: unknown): number | null {
  const timestamp = (message as { timestamp?: unknown } | null | undefined)?.timestamp;
  return typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : null;
}

// The user text without our request-only hint, so re-sending an already hinted message stays anchored.
function originalUserText(message: unknown): string {
  const content = (message as { content?: unknown } | null | undefined)?.content;
  if (typeof content === "string") {
    if (content === ONLY_HINT) return "";
    if (content.endsWith("\n" + ONLY_HINT)) return content.slice(0, -(ONLY_HINT.length + 1));
    return content;
  }
  if (Array.isArray(content)) {
    let blocks = content;
    const last = content[content.length - 1];
    if (
      last &&
      typeof last === "object" &&
      (last as { type?: unknown }).type === "text" &&
      (last as { text?: unknown }).text === ONLY_HINT
    ) {
      blocks = content.slice(0, -1);
    }
    return blocks
      .map((block) =>
        block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
          ? (block as { text: string }).text
          : "",
      )
      .join("");
  }
  return "";
}

function hasOnlyHint(message: unknown): boolean {
  const content = (message as { content?: unknown } | null | undefined)?.content;
  if (typeof content === "string") return content === ONLY_HINT || content.endsWith("\n" + ONLY_HINT);
  if (Array.isArray(content)) {
    const last = content[content.length - 1];
    return (
      !!last &&
      typeof last === "object" &&
      (last as { type?: unknown }).type === "text" &&
      (last as { text?: unknown }).text === ONLY_HINT
    );
  }
  return false;
}

function appendOnlyHint(message: any): any {
  if (hasOnlyHint(message)) return message;
  const content = message?.content;
  let nextContent: unknown;
  if (typeof content === "string") {
    nextContent = content === "" ? ONLY_HINT : content + "\n" + ONLY_HINT;
  } else if (Array.isArray(content)) {
    nextContent = [...content, { type: "text", text: ONLY_HINT }];
  } else {
    nextContent = ONLY_HINT;
  }
  return { ...message, content: nextContent };
}

function anchorMatches(anchor: MessageAnchor, message: unknown): boolean {
  const ts = messageTimestamp(message);
  if (anchor.timestamp !== null && ts !== null) return anchor.timestamp === ts;
  return originalUserText(message) === anchor.text;
}

export default function ptcModeExtension(pi: ExtensionAPI, options?: PtcModeOptions) {
  let currentMode: PtcMode = "off";
  const settingsPath = options?.settingsPath ?? SETTINGS_PATH;
  const anchors: MessageAnchor[] = [];

  function hasRegisteredCodemode(): boolean {
    return pi.getAllTools().some((tool) => tool?.name === CODEMODE_TOOL);
  }

  // A registered `codemode` always stays in the active tool list; never remove any other tool either.
  function ensureCodemodeActive(): void {
    if (!hasRegisteredCodemode()) return;
    const active = pi.getActiveTools();
    if (active.includes(CODEMODE_TOOL)) return;
    pi.setActiveTools([...active, CODEMODE_TOOL]);
  }

  function applyMode(mode: PtcMode, ctx: ExtensionContext, persistSettings: boolean): void {
    currentMode = mode;
    if (persistSettings && mode !== "off") {
      writeSettingsCodemodeMode(mode, settingsPath);
    }
    // Mode switches themselves never call setActiveTools; only a missing registered codemode is added.
    ensureCodemodeActive();
    ctx.ui?.setStatus?.("xh_ptc", `执行模式: ${MODE_LABELS[mode]}`);
  }

  function restore(ctx: ExtensionContext): void {
    // `codemode` stays active in every mode, so settings can be resolved after it is made active.
    ensureCodemodeActive();
    let saved: PtcMode | null = null;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === ENTRY_TYPE && entry.data && typeof entry.data === "object") {
        const parsed = normalizeMode((entry.data as { mode?: unknown }).mode);
        if (parsed !== null) saved = parsed;
      }
    }
    const resolved = saved ?? readInitialModeFromSettings(pi, settingsPath);
    applyMode(resolved, ctx, false);
  }

  pi.on("session_start", async (_event, ctx) => restore(ctx));
  pi.on("session_tree", async (_event, ctx) => restore(ctx));

  // Keep `codemode` in the active tool list; never touch systemPromptOptions / its sections, so the
  // tool definitions and the system prompt stay identical across mode switches.
  pi.on("before_agent_start", async () => {
    ensureCodemodeActive();
  });

  // `off`: block codemode calls while it stays in the active tool list. Other tools are untouched.
  pi.on("tool_call", async (event) => {
    if (currentMode !== "off") return undefined;
    if ((event as any)?.toolName !== CODEMODE_TOOL) return undefined;
    if (!hasRegisteredCodemode()) return undefined;
    return { block: true, reason: OFF_BLOCK_REASON };
  });

  // `only`: append a request-only hint to the last user message sent to the model. The session record
  // is not modified (no appendEntry / sendMessage). Each user message freezes its hint decision when
  // first seen: a message seen in `only` keeps the same hint on every later request; messages first
  // seen outside `only` (or newer than a mode switch) are never hinted afterwards.
  pi.on("context", async (event) => {
    const messages = (event as any)?.messages;
    if (!Array.isArray(messages)) return undefined;
    const list: any[] = messages;

    let lastUserIndex = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      const message = list[i];
      if (message && typeof message === "object" && message.role === "user") {
        lastUserIndex = i;
        break;
      }
    }
    if (lastUserIndex >= 0) {
      const lastUser = list[lastUserIndex];
      const known = anchors.some((anchor) => anchorMatches(anchor, lastUser));
      if (!known) {
        const hint = currentMode === "only" && hasRegisteredCodemode() ? ONLY_HINT : null;
        anchors.push({ timestamp: messageTimestamp(lastUser), text: originalUserText(lastUser), hint });
        while (anchors.length > MAX_MESSAGE_ANCHORS) anchors.shift();
      }
    }

    let next: any[] | null = null;
    for (let i = 0; i < list.length; i++) {
      const message = list[i];
      if (!message || typeof message !== "object" || message.role !== "user") continue;
      const anchor = anchors.find((item) => item.hint !== null && anchorMatches(item, message));
      if (!anchor || hasOnlyHint(message)) continue;
      if (next === null) next = list.slice();
      next[i] = appendOnlyHint(message);
    }
    return next === null ? undefined : ({ messages: next } as any);
  });

  pi.registerCommand("ptc", {
    description: "切换原生 PTC（codemode）执行模式：/ptc [off|hybrid|only|status]",
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim().toLowerCase();
      if (arg === "" || arg === "status") {
        ctx.ui?.setStatus?.("xh_ptc", `执行模式: ${MODE_LABELS[currentMode]}`);
        return;
      }
      const next = normalizeMode(arg);
      if (next === null) {
        ctx.ui?.notify?.(`不支持的模式「${arg}」，可选：/ptc off | hybrid | only | status`, "warning");
        return;
      }
      pi.appendEntry(ENTRY_TYPE, { mode: next, updatedAt: new Date().toISOString() });
      applyMode(next, ctx, true);
    },
  });
}
