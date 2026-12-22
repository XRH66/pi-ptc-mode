// starter-slice1/extensions/ptc-mode/index.test.ts
// Unit tests for ptc-mode (Batch 8: switching modes no longer changes the active tool list or the system prompt).
// Run with: node --test starter-slice1/extensions/ptc-mode/index.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import ptcModeExtension from "./index.ts";

const ONLY_HINT =
  "[PTC_ONLY] Prefer batching multi-step file search, bulk edits, MCP and terminal orchestration into a single codemode call.";
const OFF_REASON = "PTC mode is off; use the regular tools directly.";

interface SetupOptions {
  tools?: string[];
  active?: string[];
  branch?: any[];
  settings?: unknown;
}

function createCtx(branch: any[]) {
  const statuses: Record<string, string> = {};
  const notifications: Array<{ message: string; level?: string }> = [];
  const ctx: any = {
    sessionManager: { getBranch: () => branch, getEntries: () => branch, getSessionId: () => "s1" },
    ui: {
      setStatus(key: string, value: string) {
        statuses[key] = value;
      },
      notify(message: string, level?: string) {
        notifications.push({ message, level });
      },
    },
  };
  return { ctx, statuses, notifications };
}

// Every test gets its own temp settings path so /ptc never touches the real ~/.pi directory.
function setup(options: SetupOptions = {}) {
  const tools = options.tools ?? ["read", "bash", "codemode"];
  let active = (options.active ?? tools).slice();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ptc-mode-test-"));
  const settingsPath = path.join(dir, "settings.json");
  if (options.settings !== undefined) {
    fs.writeFileSync(settingsPath, JSON.stringify(options.settings, null, 2) + "\n", "utf8");
  }

  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const commands = new Map<string, any>();
  const entries: Array<{ customType: string; data: any }> = [];
  const sentMessages: any[][] = [];
  const setActiveCalls: string[][] = [];
  const { ctx, statuses, notifications } = createCtx(options.branch ?? []);

  const pi: any = {
    on(event: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        handlers.set(event, (handlers.get(event) ?? []).filter((item) => item !== handler));
      };
    },
    registerCommand(name: string, command: any) {
      commands.set(name, command);
    },
    getAllTools() {
      return tools.map((name) => ({ name }));
    },
    getActiveTools() {
      return active.slice();
    },
    setActiveTools(next: string[]) {
      setActiveCalls.push(next.slice());
      active = next.slice();
    },
    appendEntry(customType: string, data: any) {
      entries.push({ customType, data });
    },
    sendMessage(...args: any[]) {
      sentMessages.push(args);
    },
  };

  ptcModeExtension(pi, { settingsPath });

  async function emit(event: string, payload: any = {}, context: any = ctx) {
    const results: any[] = [];
    for (const handler of [...(handlers.get(event) ?? [])]) {
      results.push(await handler(payload, context));
    }
    return results.length === 1 ? results[0] : results.length === 0 ? undefined : results;
  }

  return {
    pi,
    ctx,
    statuses,
    notifications,
    commands,
    entries,
    sentMessages,
    setActiveCalls,
    emit,
    settingsPath,
    getActive: () => active.slice(),
    getTools: () => tools.slice(),
    async runCommand(args: string) {
      const command = commands.get("ptc");
      assert.ok(command, "/ptc command is registered");
      await command.handler(args, ctx);
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("keeps the active tool list and system prompt sections identical in all three modes", async (t) => {
  const h = setup({ settings: { codemode: { mode: "on" } } });
  t.after(h.cleanup);
  await h.emit("session_start", { type: "session_start" });
  assert.equal(h.statuses.xh_ptc, "执行模式: 混合 PTC");
  assert.deepEqual(h.getActive(), ["read", "bash", "codemode"]);

  const sections = { base: "base prompt", other: "keep me" };
  const systemPromptOptions = { sections };
  const sectionsBaseline = JSON.stringify(sections);
  const activeBaseline = h.getActive();
  const labels: Record<string, string> = { only: "纯 PTC", hybrid: "混合 PTC", off: "标准模式" };

  for (const mode of ["only", "hybrid", "off"] as const) {
    await h.runCommand(mode);
    assert.equal(h.statuses.xh_ptc, `执行模式: ${labels[mode]}`);
    assert.deepEqual(h.getActive(), activeBaseline);
    assert.equal(h.getActive().includes("codemode"), true);

    const event = { systemPromptOptions, systemPrompt: "main prompt" };
    const result = await h.emit("before_agent_start", event);
    assert.equal(result, undefined);
    assert.equal(JSON.stringify(sections), sectionsBaseline);
    assert.deepEqual(Object.keys(sections).sort(), ["base", "other"]);
    assert.equal("xh_ptc_mode" in sections, false);
    assert.equal(event.systemPromptOptions, systemPromptOptions);
    assert.deepEqual(h.getActive(), activeBaseline);
    assert.equal(h.getActive().includes("codemode"), true);
  }

  // Switching modes never had to call setActiveTools: codemode was already active and stays there.
  assert.deepEqual(h.setActiveCalls, []);
  // The command still records each switch in the session branch (existing behavior).
  assert.deepEqual(h.entries.map((entry) => entry.data.mode), ["only", "hybrid", "off"]);
});

test("never edits or deletes existing system prompt sections, including a pre-existing xh_ptc_mode", async (t) => {
  const h = setup({ settings: { codemode: { mode: "on" } } });
  t.after(h.cleanup);
  await h.emit("session_start", {});
  const sections: Record<string, string> = { keep: "yes", xh_ptc_mode: "pre-existing text" };

  for (const mode of ["only", "off", "hybrid"] as const) {
    await h.runCommand(mode);
    const event = { systemPromptOptions: { sections } };
    const result = await h.emit("before_agent_start", event);
    assert.equal(result, undefined);
    assert.deepEqual(sections, { keep: "yes", xh_ptc_mode: "pre-existing text" });
  }
});

test("ensures a registered codemode is active on session_start, session_tree and before_agent_start without removing other tools", async (t) => {
  const h = setup({ active: ["read", "bash"], settings: { codemode: { mode: "on" } } });
  t.after(h.cleanup);

  await h.emit("session_start", {});
  assert.deepEqual(h.getActive(), ["read", "bash", "codemode"]);
  assert.deepEqual(h.setActiveCalls, [["read", "bash", "codemode"]]);
  assert.equal(h.statuses.xh_ptc, "执行模式: 混合 PTC");

  // A tree switch / another extension resetting the active list must not leave codemode out.
  h.pi.setActiveTools(["read"]);
  h.setActiveCalls.length = 0;
  await h.emit("session_tree", {});
  assert.deepEqual(h.getActive(), ["read", "codemode"]);
  assert.deepEqual(h.setActiveCalls, [["read", "codemode"]]);

  for (const mode of ["off", "hybrid", "only"] as const) {
    await h.runCommand(mode);
    h.pi.setActiveTools(["bash"]);
    h.setActiveCalls.length = 0;
    await h.emit("before_agent_start", { systemPromptOptions: { sections: { a: "b" } } });
    assert.deepEqual(h.getActive(), ["bash", "codemode"]);
    assert.deepEqual(h.setActiveCalls, [["bash", "codemode"]]);
    assert.equal(h.getActive().includes("codemode"), true);
  }
});

test("switching modes never calls setActiveTools when codemode is already active", async (t) => {
  const h = setup({ settings: { codemode: { mode: "on" } } });
  t.after(h.cleanup);
  await h.emit("session_start", {});
  h.setActiveCalls.length = 0;
  const baseline = h.getActive();

  for (const mode of ["off", "only", "hybrid", "off", "hybrid", "only"]) {
    await h.runCommand(mode);
    assert.deepEqual(h.getActive(), baseline);
    assert.equal(h.getActive().includes("codemode"), true);
    assert.equal(h.setActiveCalls.length, 0);
  }
});

test("off mode blocks codemode calls but not other tools; hybrid and only allow codemode", async (t) => {
  const h = setup({ settings: { codemode: { mode: "on" } } });
  t.after(h.cleanup);
  await h.emit("session_start", {});
  await h.runCommand("off");
  assert.equal(h.statuses.xh_ptc, "执行模式: 标准模式");
  assert.deepEqual(h.getActive(), ["read", "bash", "codemode"]);

  assert.deepEqual(await h.emit("tool_call", { toolName: "codemode", toolCallId: "c1", input: {} }), {
    block: true,
    reason: OFF_REASON,
  });
  assert.equal(await h.emit("tool_call", { toolName: "read", toolCallId: "c2", input: { path: "a.txt" } }), undefined);
  assert.equal(await h.emit("tool_call", { toolName: "bash", toolCallId: "c3", input: { command: "echo hi" } }), undefined);

  for (const mode of ["hybrid", "only"] as const) {
    await h.runCommand(mode);
    assert.equal(await h.emit("tool_call", { toolName: "codemode", toolCallId: "c4", input: {} }), undefined);
  }
});

test("only appends the hint to the newest user message in the context copy only, without writing the session", async (t) => {
  const h = setup({ settings: { codemode: { mode: "only" } } });
  t.after(h.cleanup);
  await h.emit("session_start", {});
  assert.equal(h.statuses.xh_ptc, "执行模式: 纯 PTC");

  const firstUser = { role: "user", content: "first question", timestamp: 1000 };
  const assistant = { role: "assistant", content: [{ type: "text", text: "answer" }], timestamp: 1500 };
  const lastUser = { role: "user", content: "second question", timestamp: 2000 };
  const messages = [firstUser, assistant, lastUser];
  const snapshot = JSON.parse(JSON.stringify(messages));
  const entriesBefore = h.entries.length;
  const sentBefore = h.sentMessages.length;

  const result = await h.emit("context", { messages });
  assert.ok(result && Array.isArray(result.messages));
  assert.notEqual(result.messages, messages);
  assert.equal(result.messages.length, 3);
  assert.equal(result.messages[0], firstUser);
  assert.equal(result.messages[0].content, "first question");
  assert.equal(result.messages[1], assistant);
  assert.equal(result.messages[2].content, "second question\n" + ONLY_HINT);
  // Input messages and the session record are untouched; no message is sent or appended.
  assert.equal(lastUser.content, "second question");
  assert.deepEqual(JSON.parse(JSON.stringify(messages)), snapshot);
  assert.equal(h.entries.length, entriesBefore);
  assert.equal(h.sentMessages.length, sentBefore);
});

test("only appends one hint text block to array content and handles empty content", async (t) => {
  const h = setup({ settings: { codemode: { mode: "only" } } });
  t.after(h.cleanup);
  await h.emit("session_start", {});

  const blocks = [
    { type: "text", text: "inspect this image" },
    { type: "image", data: "abc", mimeType: "image/png" },
  ];
  const user = { role: "user", content: blocks, timestamp: 3000 };
  const result = await h.emit("context", { messages: [user] });
  assert.ok(result && Array.isArray(result.messages));
  const out = result.messages[0];
  assert.notEqual(out, user);
  assert.equal(out.content.length, 3);
  assert.deepEqual(out.content[0], { type: "text", text: "inspect this image" });
  assert.deepEqual(out.content[1], { type: "image", data: "abc", mimeType: "image/png" });
  assert.deepEqual(out.content[2], { type: "text", text: ONLY_HINT });
  assert.equal(blocks.length, 2);
  assert.equal(user.content, blocks);

  const empty = { role: "user", content: "", timestamp: 4000 };
  const emptyResult = await h.emit("context", { messages: [empty] });
  assert.equal(emptyResult.messages[0].content, ONLY_HINT);
});

test("the same user message always receives the same single hint; mode switches only affect newer messages", async (t) => {
  const h = setup({ settings: { codemode: { mode: "only" } } });
  t.after(h.cleanup);
  await h.emit("session_start", {});

  const msgA = { role: "user", content: "message A", timestamp: 1000 };
  const first = await h.emit("context", { messages: [msgA] });
  const second = await h.emit("context", { messages: [msgA] });
  assert.equal(first.messages[0].content, "message A\n" + ONLY_HINT);
  assert.equal(second.messages[0].content, first.messages[0].content);
  assert.equal(second.messages[0].content.split(ONLY_HINT).length - 1, 1);

  // Feeding back the already hinted copy does not stack a second hint.
  const echoed = await h.emit("context", { messages: first.messages });
  const echoedContent = echoed === undefined ? first.messages[0].content : echoed.messages[0].content;
  assert.equal(echoedContent, "message A\n" + ONLY_HINT);
  assert.equal(echoedContent.split(ONLY_HINT).length - 1, 1);

  // Another request in the same turn (assistant/tool messages after the same user message) keeps the hint.
  const sameTurn = await h.emit("context", {
    messages: [msgA, { role: "assistant", content: [{ type: "text", text: "calling a tool" }], timestamp: 1100 }],
  });
  assert.equal(sameTurn.messages[0].content, "message A\n" + ONLY_HINT);

  // Switch to hybrid: the old message still gets the same hint, new messages get none.
  await h.runCommand("hybrid");
  const msgB = { role: "user", content: "message B", timestamp: 2000 };
  const inHybrid = await h.emit("context", { messages: [msgA, msgB] });
  assert.equal(inHybrid.messages[0].content, "message A\n" + ONLY_HINT);
  assert.equal(inHybrid.messages[1].content, "message B");
  assert.equal(msgB.content, "message B");

  // Switch to off: the old hinted message stays hinted, the new message stays plain.
  await h.runCommand("off");
  const msgC = { role: "user", content: "message C", timestamp: 3000 };
  const inOff = await h.emit("context", { messages: [msgA, msgB, msgC] });
  assert.equal(inOff.messages[0].content, "message A\n" + ONLY_HINT);
  assert.equal(inOff.messages[1].content, "message B");
  assert.equal(inOff.messages[2].content, "message C");
  assert.equal(msgC.content, "message C");

  // Switching back to only does not retroactively hint messages seen before the switch.
  await h.runCommand("only");
  const backToOnly = await h.emit("context", { messages: [msgA, msgB, msgC] });
  assert.equal(backToOnly.messages[0].content, "message A\n" + ONLY_HINT);
  assert.equal(backToOnly.messages[1].content, "message B");
  assert.equal(backToOnly.messages[2].content, "message C");

  // Only a user message that appears after the switch gets the hint.
  const msgD = { role: "user", content: "message D", timestamp: 4000 };
  const withNew = await h.emit("context", { messages: [msgA, msgB, msgC, msgD] });
  assert.equal(withNew.messages[0].content, "message A\n" + ONLY_HINT);
  assert.equal(withNew.messages[1].content, "message B");
  assert.equal(withNew.messages[2].content, "message C");
  assert.equal(withNew.messages[3].content, "message D\n" + ONLY_HINT);
});

test("anchors by timestamp when present and falls back to original text without timestamps", async (t) => {
  const h = setup({ settings: { codemode: { mode: "only" } } });
  t.after(h.cleanup);
  await h.emit("session_start", {});
  const a = { role: "user", content: "same text", timestamp: 1000 };
  await h.emit("context", { messages: [a] });
  await h.runCommand("hybrid");
  // Same text with a different timestamp is a different message, so it is not hinted.
  const b = { role: "user", content: "same text", timestamp: 2000 };
  const byTimestamp = await h.emit("context", { messages: [a, b] });
  assert.equal(byTimestamp.messages[0].content, "same text\n" + ONLY_HINT);
  assert.equal(byTimestamp.messages[1].content, "same text");

  const h2 = setup({ settings: { codemode: { mode: "only" } } });
  t.after(h2.cleanup);
  await h2.emit("session_start", {});
  const noTsOld = { role: "user", content: "no timestamp" };
  const firstNoTs = await h2.emit("context", { messages: [noTsOld] });
  assert.equal(firstNoTs.messages[0].content, "no timestamp\n" + ONLY_HINT);
  await h2.runCommand("hybrid");
  const noTsNew = { role: "user", content: "different text" };
  const byText = await h2.emit("context", { messages: [noTsOld, noTsNew] });
  assert.equal(byText.messages[0].content, "no timestamp\n" + ONLY_HINT);
  assert.equal(byText.messages[1].content, "different text");

  // Without timestamps, an already hinted copy still matches by original text and is not stacked.
  const echoedNoTs = await h2.emit("context", { messages: firstNoTs.messages });
  const contentNoTs = echoedNoTs === undefined ? firstNoTs.messages[0].content : echoedNoTs.messages[0].content;
  assert.equal(contentNoTs, "no timestamp\n" + ONLY_HINT);
  assert.equal(contentNoTs.split(ONLY_HINT).length - 1, 1);
});

test("codemode not registered: no errors, no interception, no hint, no tool changes", async (t) => {
  const h = setup({
    tools: ["read", "bash"],
    active: ["read", "bash"],
    settings: { codemode: { mode: "only" } },
  });
  t.after(h.cleanup);
  await h.emit("session_start", {});
  assert.equal(h.statuses.xh_ptc, "执行模式: 标准模式");
  assert.deepEqual(h.getActive(), ["read", "bash"]);
  assert.deepEqual(h.setActiveCalls, []);

  const sections = { keep: "me" };
  const sectionsBefore = JSON.stringify(sections);
  const beforeResult = await h.emit("before_agent_start", { systemPromptOptions: { sections } });
  assert.equal(beforeResult, undefined);
  assert.equal(JSON.stringify(sections), sectionsBefore);

  assert.equal(await h.emit("tool_call", { toolName: "codemode", toolCallId: "t1", input: {} }), undefined);
  assert.equal(await h.emit("tool_call", { toolName: "read", toolCallId: "t2", input: {} }), undefined);

  const messages = [{ role: "user", content: "hello", timestamp: 1000 }];
  assert.equal(await h.emit("context", { messages }), undefined);
  assert.equal(messages[0].content, "hello");

  await h.emit("session_tree", {});
  assert.deepEqual(h.getActive(), ["read", "bash"]);
  assert.deepEqual(h.setActiveCalls, []);

  // /ptc still switches state/status/settings without touching tools, and never intercepts or hints.
  await h.runCommand("only");
  assert.equal(h.statuses.xh_ptc, "执行模式: 纯 PTC");
  assert.deepEqual(h.getActive(), ["read", "bash"]);
  assert.deepEqual(h.setActiveCalls, []);
  assert.equal(await h.emit("tool_call", { toolName: "codemode", toolCallId: "t3", input: {} }), undefined);
  const onlyMessages = [{ role: "user", content: "hello", timestamp: 2000 }];
  assert.equal(await h.emit("context", { messages: onlyMessages }), undefined);
  assert.equal(onlyMessages[0].content, "hello");
});

test("session_start and session_tree restore the saved branch mode and fall back to settings", async (t) => {
  const branch = [
    { type: "message", id: "m1", message: { role: "user", content: "hi" } },
    { type: "custom", customType: "xh_ptc_mode", data: { mode: "off" } },
    { type: "custom", customType: "xh_ptc_mode", data: { mode: "only" } },
    { type: "custom", customType: "other", data: { mode: "off" } },
  ];
  const h = setup({ branch, settings: { codemode: { mode: "on" } } });
  t.after(h.cleanup);
  await h.emit("session_start", {});
  assert.equal(h.statuses.xh_ptc, "执行模式: 纯 PTC");
  assert.deepEqual(h.getActive(), ["read", "bash", "codemode"]);
  // The restored only mode actually drives context and tool_call.
  assert.equal(await h.emit("tool_call", { toolName: "codemode", toolCallId: "t1", input: {} }), undefined);
  const ctxResult = await h.emit("context", { messages: [{ role: "user", content: "question", timestamp: 10 }] });
  assert.equal(ctxResult.messages[0].content, "question\n" + ONLY_HINT);

  const h2 = setup({ branch: [], settings: { codemode: { mode: "only" } } });
  t.after(h2.cleanup);
  await h2.emit("session_tree", {});
  assert.equal(h2.statuses.xh_ptc, "执行模式: 纯 PTC");
  assert.deepEqual(h2.getActive(), ["read", "bash", "codemode"]);

  const h3 = setup({ branch: [], settings: { codemode: { mode: "on" } } });
  t.after(h3.cleanup);
  await h3.emit("session_tree", {});
  assert.equal(h3.statuses.xh_ptc, "执行模式: 混合 PTC");

  const h4 = setup({ branch: [], settings: { codemode: { mode: "on" } }, active: ["read", "bash"] });
  t.after(h4.cleanup);
  await h4.emit("session_start", {});
  assert.deepEqual(h4.getActive(), ["read", "bash", "codemode"]);
  assert.equal(h4.statuses.xh_ptc, "执行模式: 混合 PTC");

  const h5 = setup({ branch: [] });
  t.after(h5.cleanup);
  await h5.emit("session_start", {});
  assert.equal(h5.statuses.xh_ptc, "执行模式: 混合 PTC");
  assert.equal(fs.existsSync(h5.settingsPath), false);
});

test("/ptc command, settings persistence and status display keep their behavior", async (t) => {
  const h = setup({ settings: { other: true, codemode: { keep: 1, mode: "on" } } });
  t.after(h.cleanup);
  await h.emit("session_start", {});
  assert.equal(h.statuses.xh_ptc, "执行模式: 混合 PTC");

  // status and empty args only display the current mode
  await h.runCommand("status");
  assert.equal(h.statuses.xh_ptc, "执行模式: 混合 PTC");
  await h.runCommand("");
  assert.equal(h.statuses.xh_ptc, "执行模式: 混合 PTC");
  assert.equal(h.entries.length, 0);
  const shown = { message: "执行模式: 混合 PTC（跟随新会话默认）", level: "info" };
  assert.deepEqual(h.notifications.splice(0), [shown, shown]);

  // unknown mode warns and changes nothing
  await h.runCommand("bogus");
  assert.deepEqual(h.notifications, [
    { message: "不支持的模式「bogus」，可选：/ptc off | hybrid | only | status", level: "warning" },
  ]);
  assert.equal(h.entries.length, 0);
  assert.equal(h.statuses.xh_ptc, "执行模式: 混合 PTC");
  assert.equal(JSON.parse(fs.readFileSync(h.settingsPath, "utf8")).codemode.mode, "on");

  // only persists codemode.mode = "only" and records a branch entry, keeping other fields
  await h.runCommand("only");
  assert.equal(h.statuses.xh_ptc, "执行模式: 纯 PTC");
  assert.equal(h.entries.length, 1);
  assert.equal(h.entries[0].customType, "xh_ptc_mode");
  assert.equal(h.entries[0].data.mode, "only");
  assert.ok(!Number.isNaN(Date.parse(h.entries[0].data.updatedAt)));
  assert.deepEqual(JSON.parse(fs.readFileSync(h.settingsPath, "utf8")), {
    other: true,
    codemode: { keep: 1, mode: "only" },
  });

  // hybrid persists codemode.mode = "on"
  await h.runCommand("hybrid");
  assert.equal(h.statuses.xh_ptc, "执行模式: 混合 PTC");
  assert.equal(h.entries.length, 2);
  assert.equal(h.entries[1].data.mode, "hybrid");
  assert.equal(JSON.parse(fs.readFileSync(h.settingsPath, "utf8")).codemode.mode, "on");

  // off does not rewrite the settings file (existing behavior), still records the branch entry
  const beforeOff = fs.readFileSync(h.settingsPath, "utf8");
  await h.runCommand("off");
  assert.equal(h.statuses.xh_ptc, "执行模式: 标准模式");
  assert.equal(h.entries.length, 3);
  assert.equal(h.entries[2].data.mode, "off");
  assert.equal(fs.readFileSync(h.settingsPath, "utf8"), beforeOff);

  // aliases still normalize like before
  for (const [alias, label, mode] of [
    ["standard", "标准模式", "off"],
    ["none", "标准模式", "off"],
    ["on", "混合 PTC", "hybrid"],
    ["mixed", "混合 PTC", "hybrid"],
    ["pure", "纯 PTC", "only"],
    ["ptc", "纯 PTC", "only"],
  ] as const) {
    await h.runCommand(alias);
    assert.equal(h.statuses.xh_ptc, `执行模式: ${label}`);
    assert.equal(h.entries[h.entries.length - 1].data.mode, mode);
  }
});

test("a settings file with a BOM keeps every key; a damaged one is left alone and the user is told", async (t) => {
  const h = setup({});
  t.after(h.cleanup);
  await h.emit("session_start", {});
  fs.writeFileSync(h.settingsPath, "\ufeff" + JSON.stringify({ defaultModel: "m", theme: "dark" }), "utf8");
  await h.runCommand("only");
  assert.deepEqual(JSON.parse(fs.readFileSync(h.settingsPath, "utf8")), { defaultModel: "m", theme: "dark", codemode: { mode: "only" } });
  assert.equal(h.notifications.length, 0);

  const damaged = '{ "defaultModel": "m", // note\n }';
  fs.writeFileSync(h.settingsPath, damaged, "utf8");
  await h.runCommand("hybrid");
  assert.equal(h.statuses.xh_ptc, "执行模式: 混合 PTC");
  assert.equal(fs.readFileSync(h.settingsPath, "utf8"), damaged);
  assert.match(h.notifications[0].message, /没能存为新会话的默认/);
  assert.deepEqual(fs.readdirSync(path.dirname(h.settingsPath)), ["settings.json"]);
});

test("off clears a leftover global only, so the next session does not start in pure PTC", async (t) => {
  const h = setup({ settings: { codemode: { keep: 1, mode: "only" } } });
  t.after(h.cleanup);
  await h.emit("session_start", {});
  await h.runCommand("off");
  assert.deepEqual(JSON.parse(fs.readFileSync(h.settingsPath, "utf8")), { codemode: { keep: 1, mode: "on" } });
});

test("saving waits for the lock Pi holds and keeps what Pi wrote meanwhile", async (t) => {
  const h = setup({ settings: {} });
  t.after(h.cleanup);
  await h.emit("session_start", {});
  const lock = `${fs.realpathSync(h.settingsPath)}.lock`;
  fs.mkdirSync(lock);
  const pending = h.runCommand("only");
  await new Promise((resolve) => setTimeout(resolve, 60));
  fs.writeFileSync(h.settingsPath, '{"fromPi":1}', "utf8");
  fs.rmdirSync(lock);
  await pending;
  assert.deepEqual(JSON.parse(fs.readFileSync(h.settingsPath, "utf8")), { fromPi: 1, codemode: { mode: "only" } });
  assert.equal(fs.existsSync(lock), false);
});
