import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { LoginCancelledError, getKey, getProviders, login, readConfig, saveConfig, saveKey } from "../src/auth.ts";
import { createCheckpoints } from "../src/checkpoints.ts";
import { loadContext } from "../src/context.ts";
import { clearLiveModelCache, liveModels, parseSpec, pickLiveFallback, resolveModel, ModelError } from "../src/models.ts";
import { priceKey } from "../src/pricing.ts";
import { allProviders, type ProviderDef } from "../src/providers.ts";
import { resultSuffix } from "../src/render.ts";
import { createSession } from "../src/session.ts";
import { createApprover } from "../src/approval.ts";
import { createEditTool } from "../src/tools/edit.ts";
import { grepRg, makeGrepTool } from "../src/tools/grep.ts";
import { createLsTool } from "../src/tools/ls.ts";
import { createTaskTool } from "../src/tools/task.ts";
import { Composer } from "../src/ui/composer.ts";
import { decodeKeys } from "../src/ui/keys.ts";
import { InputPanel, ListPanel } from "../src/ui/panels.ts";
import { renderPanes } from "../src/ui/race.ts";
import { stripAnsi, width, wrapPlain } from "../src/ui/text.ts";
import { toolOutcome } from "../src/ui/transcript.ts";
import { PathEscapeError, safeResolve } from "../src/util/paths.ts";
import type { IO, ResolvedModel, ToolContext } from "../src/types.ts";

const silentIO: IO = {
  confirm: async () => "y",
  choose: async (_q, o) => o[0] ?? "",
  prompt: async () => null,
  secret: async () => "",
  withPaused: (fn) => fn(),
  info() {},
};

// ─── Config, auth, provider and model resolution edge cases ───────────────────────────────────────

describe("initialization: config, auth, and model resolution", () => {
  const envNames = [
    "LEX_HOME", "LEX_MODEL", "AI_GATEWAY_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY",
    "GEMINI_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY",
  ] as const;
  let home: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(async () => {
    savedEnv = Object.fromEntries(envNames.map((n) => [n, process.env[n]]));
    home = await mkdtemp(path.join(tmpdir(), "lex-edge-home-"));
    for (const n of envNames) delete process.env[n];
    process.env.LEX_HOME = home;
    clearLiveModelCache();
  });

  afterEach(async () => {
    for (const n of envNames) {
      if (savedEnv[n] === undefined) delete process.env[n];
      else process.env[n] = savedEnv[n];
    }
    clearLiveModelCache();
    await rm(home, { recursive: true, force: true });
  });

  test("malformed config.json and auth.json shapes never crash startup", async () => {
    for (const bad of ["null", "[]", '"hello"', '{"providers": null}', '{"providers": {"bad": null, "empty": {}}}']) {
      await writeFile(path.join(home, "config.json"), bad);
      expect(await readConfig()).toBeDefined();
      expect((await getProviders()).length).toBeGreaterThan(0);
    }
    await writeFile(path.join(home, "config.json"), "[]");
    await saveConfig({ defaultModel: "ollama:qwen3" });
    expect(await readConfig()).toEqual({ defaultModel: "ollama:qwen3" });

    await writeFile(path.join(home, "auth.json"), "[]");
    expect(await getKey("openai")).toBeUndefined();
    await saveKey("openai", "sk-valid-key");
    expect(await getKey("openai")).toBe("sk-valid-key");
  });

  test("allProviders skips malformed custom entries", () => {
    const providers = allProviders({
      valid: { baseURL: "http://127.0.0.1:8000/v1", models: ["m1"] },
      missingUrl: { baseURL: "   " },
      badEntry: null as any,
    });
    expect(providers.some((p) => p.id === "valid")).toBe(true);
    expect(providers.some((p) => p.id === "missingUrl")).toBe(false);
    expect(providers.some((p) => p.id === "badEntry")).toBe(false);
  });

  test("parseSpec is case-insensitive on provider ids, trims model ids, and rejects empty specs", () => {
    expect(parseSpec("OpenAI:gpt-6.2-sol", () => false)).toEqual({ provider: "openai", id: "gpt-6.2-sol" });
    expect(parseSpec("ANTHROPIC", () => false)).toEqual({ provider: "anthropic", id: "" });
    expect(parseSpec("openai:   ", () => false)).toEqual({ provider: "openai", id: "" });
    expect(() => parseSpec("   ", () => false)).toThrow(ModelError);
  });

  test("stale defaultModel in config.json falls back to another configured provider, while explicit --model stays strict", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ data: [{ id: "live-chat-model" }] }),
    });
    try {
      await writeFile(path.join(home, "config.json"), JSON.stringify({
        defaultModel: "removed-provider:foo",
        providers: {
          customkeyed: { baseURL: new URL("/v1", server.url).href, apiKeyEnv: "GROQ_API_KEY" },
        },
      }));
      process.env.GROQ_API_KEY = "gsk_test12345678";
      // Blank LEX_MODEL is treated as unset.
      process.env.LEX_MODEL = "   ";
      const resolved = await resolveModel();
      expect(resolved.provider).toBe("groq");

      // Explicit spec still fails strictly.
      await expect(resolveModel("openai:gpt-6.2-sol")).rejects.toThrow(/No openai key/);
    } finally {
      await server.stop(true);
    }
  });

  test("resolveModel picks a live chat model when hardcoded candidates are absent, and detects empty local servers", async () => {
    let modelsToServe = ["text-embedding-3-small", "custom-chat-2.0"];
    let failOnce = true;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        if (failOnce) {
          failOnce = false;
          return new Response("down", { status: 503 });
        }
        return Response.json({ data: modelsToServe.map((id) => ({ id })) });
      },
    });
    try {
      const def: ProviderDef = {
        id: "myprov",
        label: "My Provider",
        kind: "openai-compatible",
        baseURL: new URL("/v1", server.url).href,
        models: ["nonexistent-default"],
      };
      // First call fails (503) -> returns undefined and MUST NOT cache the failure.
      expect(await liveModels(def, "key1", 2000)).toBeUndefined();
      // Second call succeeds -> returns live list.
      expect(await liveModels(def, "key1", 2000)).toEqual(["text-embedding-3-small", "custom-chat-2.0"]);
      // Fallback skips embedding and picks chat model.
      expect(pickLiveFallback(def, ["text-embedding-3-small", "custom-chat-2.0"])).toBe("custom-chat-2.0");

      // Empty local server reports "no models loaded" instead of "Couldn't reach".
      modelsToServe = [];
      clearLiveModelCache();
      await writeFile(path.join(home, "config.json"), JSON.stringify({
        providers: { localempty: { baseURL: new URL("/v1", server.url).href } },
      }));
      await expect(resolveModel("localempty")).rejects.toThrow(/has no models loaded/);
    } finally {
      await server.stop(true);
    }
  });

  test("login rejects local providers, avoids substring collisions like vertexai->xai, and rejects multiline keys", async () => {
    await expect(login(silentIO, { providerId: "ollama" })).rejects.toThrow(/local and does not require an API key/);
    const vertexIO: IO = { ...silentIO, choose: async () => "vertexai" };
    await expect(login(vertexIO)).rejects.toThrow(/Unknown provider: vertexai/);
    const cancelIO: IO = { ...silentIO, choose: async () => "" };
    await expect(login(cancelIO)).rejects.toBeInstanceOf(LoginCancelledError);
    await expect(login(silentIO, { providerId: "openai", key: "sk-line1\nsk-line2" })).rejects.toThrow(/newline/);
  });
});

// ─── TUI keyboard, panels, composer, text and race edge cases ─────────────────────────────────────

describe("TUI edge cases", () => {
  test("decodeKeys ignores SGR mouse events, private CSI, and OSC sequences without leaking text", () => {
    expect(decodeKeys("\x1b[<64;10;20M")).toEqual([]);
    expect(decodeKeys("\x1b[?1;2c")).toEqual([]);
    expect(decodeKeys("\x1b]11;rgb:0000/0000/0000\x07a")).toEqual([{ str: "a", key: { name: "a", sequence: "a" } }]);
    expect(decodeKeys("\x1b[13;2u")).toEqual([{ str: "\r", key: { name: "return", sequence: "\x1b[13;2u", shift: true, meta: false, ctrl: false } }]);
    expect(decodeKeys("\x1b[27;2;13~")).toEqual([{ str: "\r", key: { name: "return", sequence: "\x1b[27;2;13~", shift: true, meta: false, ctrl: false } }]);
  });

  test("wrapPlain terminates on cols <= 0 and wide characters with cols === 1", () => {
    expect(wrapPlain("hello", 0).length).toBeGreaterThan(0);
    expect(wrapPlain("日本語", 1).map((r) => r.text)).toEqual(["日", "本", "語"]);
    expect(wrapPlain("🚀a", 1).map((r) => r.text)).toEqual(["🚀", "a"]);
  });

  test("InputPanel ignores newlines in bracketed paste, supports editing, and keeps cursor in bounds for long keys", () => {
    let submitted: string | null | undefined;
    const panel = new InputPanel({ title: "Paste key", mask: true }, (v) => (submitted = v));
    for (const { str, key } of decodeKeys("\x1b[200~sk-proj-" + "a".repeat(160) + "\r\n\x1b[201~")) {
      panel.onKey(str, key);
    }
    // Still open (not prematurely submitted by pasted \r).
    expect(submitted).toBeUndefined();
    const view = panel.render(80);
    expect(view.cursor!.col).toBeLessThan(80);
    expect(width(view.lines[2]!)).toBeLessThanOrEqual(80);
    // Enter (\n) submits.
    panel.onKey("\n", { name: "enter" });
    expect(submitted).toBe("sk-proj-" + "a".repeat(160));
  });

  test("ListPanel handles empty list pageup/pagedown and narrow columns without crashing", () => {
    let got: string | null | undefined;
    const panel = new ListPanel<string>({ title: "Empty", items: [] }, (v) => (got = v as string | null));
    panel.onKey(undefined, { name: "pagedown" });
    panel.onKey(undefined, { name: "pageup" });
    expect(panel.render(20).lines.length).toBeGreaterThan(0);
    panel.onKey(undefined, { name: "escape" });
    expect(got).toBeNull();
  });

  test("Composer handles emoji surrogate pairs and Shift+Enter cleanly", () => {
    const submitted: string[] = [];
    const c = new Composer({ suggest: () => null, submit: (s) => submitted.push(s) });
    for (const { str, key } of decodeKeys("hi 🚀\x7f\x1b[13;2uok\r")) c.onKey(str, key);
    expect(submitted).toEqual(["hi \nok"]);
  });

  test("renderPanes handles empty lanes safely", () => {
    expect(renderPanes([], 80, 10)).toEqual([]);
  });
});

// ─── Security, checkpoints, session, render, pricing, context and tools ───────────────────────────

describe("core & tools edge cases", () => {
  let root: string;
  let outside: string;
  let home: string;
  let savedHome: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.LEX_HOME;
    const base = await realpath(await mkdtemp(path.join(tmpdir(), "lex-core-edge-")));
    root = path.join(base, "proj");
    outside = path.join(base, "outside");
    home = path.join(base, "home");
    await mkdir(root);
    await mkdir(outside);
    await mkdir(home);
    process.env.LEX_HOME = home;
  });

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.LEX_HOME;
    else process.env.LEX_HOME = savedHome;
    await rm(path.dirname(root), { recursive: true, force: true });
  });

  test("safeResolve blocks dangling symlinks pointing outside root and circular symlinks", async () => {
    await symlink(path.join(outside, "nonexistent.txt"), path.join(root, "dangling-out"));
    await expect(safeResolve(root, "dangling-out")).rejects.toBeInstanceOf(PathEscapeError);

    await symlink(path.join(outside, "nonexistent-dir"), path.join(root, "dangling-dir"));
    await expect(safeResolve(root, "dangling-dir/sub/file.txt")).rejects.toBeInstanceOf(PathEscapeError);

    await symlink(path.join(root, "loop-b"), path.join(root, "loop-a"));
    await symlink(path.join(root, "loop-a"), path.join(root, "loop-b"));
    await expect(safeResolve(root, "loop-a")).rejects.toBeInstanceOf(PathEscapeError);
  });

  test("checkpoints undo restores and removes files with non-ASCII and space names", async () => {
    await writeFile(path.join(root, "café notes.txt"), "before\n");
    const cp = createCheckpoints(root);
    expect(await cp.before("unicode turn")).toBe(true);
    await writeFile(path.join(root, "café notes.txt"), "after\n");
    await writeFile(path.join(root, "new résumé.txt"), "created\n");
    await cp.after();

    const r = await cp.undo();
    expect(r?.restored).toEqual(["café notes.txt"]);
    expect(r?.removed).toEqual(["new résumé.txt"]);
    expect(await readFile(path.join(root, "café notes.txt"), "utf8")).toBe("before\n");
    expect(existsSync(path.join(root, "new résumé.txt"))).toBe(false);
  });

  test("edit refuses binary files and grep handles invalid globs and pre-aborted signals cleanly", async () => {
    await writeFile(path.join(root, "img.bin"), Buffer.from([0x89, 0x50, 0x00, 0x47]));
    const ctx: ToolContext = { root, approver: createApprover(silentIO, "yolo"), io: silentIO, memoryPath: path.join(root, ".lex/memory.md") };
    const editOut = await (createEditTool(ctx) as any).execute(
      { path: "img.bin", old_string: "P", new_string: "Q" },
      { toolCallId: "t", messages: [] },
    );
    expect(editOut).toContain("binary file");

    const grepOut = await (makeGrepTool(ctx, { engine: "js" }) as any).execute(
      { pattern: "foo", glob: "[z-a]" },
      { toolCallId: "t", messages: [] },
    );
    expect(grepOut).toStartWith("Error: invalid glob");

    const aborted = await grepRg(root, root, "foo", undefined, AbortSignal.abort());
    expect(aborted).toEqual({ matches: [], total: 0 });

    // ls skips symlinks resolving outside root and handles empty pattern
    await symlink(outside, path.join(root, "escape-link"));
    await writeFile(path.join(root, "ok.txt"), "ok");
    const lsOut = await (createLsTool(ctx) as any).execute({ pattern: "" }, { toolCallId: "t", messages: [] });
    expect(lsOut).toBe("img.bin\nok.txt");
    expect(lsOut).not.toContain("escape-link");
  });

  test("bash rendering only checks exit header on line 1, not inside stdout", () => {
    const timedOutOutput = "timed out after 5000ms\nexit 0\ndone";
    expect(stripAnsi(resultSuffix("bash", { command: "x" }, timedOutOutput))).toContain("timed out");
    expect(stripAnsi(toolOutcome("bash", { command: "x" }, timedOutOutput).lines[0]!)).toBe("Timed out");
  });

  test("pricing priceKey guards specs without colons or ids", () => {
    expect(priceKey("no-colon")).toBeUndefined();
    expect(priceKey("openai:")).toBeUndefined();
  });

  test("loadContext detects branch in a freshly initialized git repo with 0 commits", async () => {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    const ctx = await loadContext(root);
    expect(ctx.gitBranch).toBe("main");
  });

  test("task falls back to parent model when cheap model fails with 404", async () => {
    const usage = {
      inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 5, text: 5, reasoning: undefined },
    };
    const parentModel = new MockLanguageModelV4({
      doStream: [{
        stream: convertArrayToReadableStream<any>([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: "parent fallback answer" },
          { type: "text-end", id: "t" },
          { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
        ]),
      }],
    });
    const missingCheap = new MockLanguageModelV4({
      doStream: async () => { throw new Error("model not found (HTTP 404)"); },
    });
    const ctx = { root, memoryPath: path.join(root, ".lex/memory.md") } as ToolContext;
    const task = createTaskTool(ctx, {
      getModel: () => ({ spec: "anthropic:claude-opus-5-5", provider: "anthropic", id: "claude-opus-5-5", model: parentModel } as ResolvedModel),
      resolve: async (spec) => ({ spec, provider: "anthropic", id: "claude-haiku-5-5", model: missingCheap } as ResolvedModel),
    });
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const out = await (task as any).execute({ description: "find something" }, { toolCallId: "x", messages: [] }).finally(() => quiet.mockRestore());
    expect(out).toBe("parent fallback answer");
  });

  test("session merges cancellation note into trailing assistant message instead of duplicating assistant roles", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        const chunk = { id: "c", object: "chat.completion.chunk", created: 1, model: "m" };
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "Partial reply" }, finish_reason: null }] })}\n\n`));
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    try {
      await writeFile(path.join(home, "config.json"), JSON.stringify({
        defaultModel: "fixture:m",
        providers: { fixture: { baseURL: new URL("/v1", server.url).href } },
      }));
      const session = await createSession({ root, io: silentIO, approver: createApprover(silentIO, "yolo"), checkpoints: false });
      const ac = new AbortController();
      const turn = await session.turn("hello", {
        signal: ac.signal,
        onChunk: (c) => { if (c.type === "text-delta") ac.abort(); },
      });
      expect(turn.aborted).toBe(true);
      const roles = session.messages.map((m) => m.role);
      // Never two consecutive assistant messages!
      for (let i = 1; i < roles.length; i++) {
        expect(roles[i] === "assistant" && roles[i - 1] === "assistant").toBe(false);
      }
      expect(JSON.stringify(session.messages[session.messages.length - 1])).toContain("The user cancelled this request");
    } finally {
      await server.stop(true);
    }
  });
});

// ─── Bundled CLI & PTY initialization edge cases ──────────────────────────────────────────────────

describe("CLI and PTY initialization edge cases", () => {
  let workspace: string;
  let bundle: string;

  beforeAll(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), "lex-cli-edge-"));
    bundle = path.join(workspace, "cli.mjs");
    const build = await Bun.build({
      entrypoints: [path.join(import.meta.dir, "../src/cli.ts")],
      target: "node",
      outdir: workspace,
      naming: "cli.mjs",
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
  });

  afterAll(async () => {
    if (workspace) await rm(workspace, { recursive: true, force: true });
  });

  test("rejects --cwd file path and non-integer --max-steps, and documents --diff in --help", async () => {
    const f = path.join(workspace, "a-file.txt");
    await writeFile(f, "hi");
    const run = async (args: string[]) => {
      const p = Bun.spawn(["node", bundle, ...args], {
        cwd: workspace,
        env: { PATH: process.env.PATH, LEX_HOME: workspace, NO_COLOR: "1" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      return { code: await p.exited, stdout: await new Response(p.stdout).text(), stderr: await new Response(p.stderr).text() };
    };

    expect((await run(["--cwd", f])).code).toBe(1);
    expect((await run(["--max-steps", "10abc"])).stderr).toContain("positive integer");
    expect((await run(["--max-steps", "3.5"])).stderr).toContain("positive integer");
    expect((await run(["--max-steps", ""])).stderr).toContain("positive integer");
    expect((await run(["--help"])).stdout).toContain("--diff");
  });

  test.skipIf(process.platform === "win32")("first-run TUI login succeeds even with stale defaultModel in config.json and bracketed-pasted key", async () => {
    const home = await mkdtemp(path.join(workspace, "tui-home-"));
    const proj = await mkdtemp(path.join(workspace, "tui-proj-"));
    // Simulate a user who previously saved openai as defaultModel, then lost the key and logs in with anthropic.
    await writeFile(path.join(home, "config.json"), JSON.stringify({ defaultModel: "openai:gpt-6.2-sol" }));

    const steps = [
      { waitFor: /Which provider\?/, send: "anthropic\r" },
      { waitFor: /Paste your ANTHROPIC_API_KEY/, send: "\x1b[200~sk-ant-test-key-123456\r\n\x1b[201~\r" },
      { waitFor: /for shortcuts/, send: "/exit\r" },
    ];
    let step = 0;
    let out = "";
    const dec = new TextDecoder();
    const child = Bun.spawn(["node", bundle, "--cwd", proj], {
      cwd: workspace,
      env: { PATH: process.env.PATH, LEX_HOME: home, NO_COLOR: "1", TMPDIR: workspace },
      timeout: 8000,
      killSignal: "SIGKILL",
      terminal: {
        cols: 100,
        rows: 30,
        data(term, bytes) {
          out += dec.decode(bytes, { stream: true });
          const next = steps[step];
          if (next?.waitFor.test(stripVTControlCharacters(out))) {
            step++;
            setTimeout(() => term.write(next.send), 50);
          }
        },
      },
    });
    try {
      expect({ code: await child.exited, step }).toEqual({ code: 0, step: steps.length });
      const auth = JSON.parse(await readFile(path.join(home, "auth.json"), "utf8"));
      expect(auth.anthropic.key).toBe("sk-ant-test-key-123456");
    } finally {
      child.terminal?.close();
    }
  });

  test("plain REPL supports /plan, /edits, /new, /remember, and # fact", async () => {
    const home = await mkdtemp(path.join(workspace, "repl-home-"));
    const proj = await mkdtemp(path.join(workspace, "repl-proj-"));
    const p = Bun.spawn(["node", bundle, "--cwd", proj, "--model", "ollama:test"], {
      cwd: workspace,
      env: { PATH: process.env.PATH, LEX_HOME: home, NO_COLOR: "1" },
      stdin: new Blob(["/plan\n/edits\n/remember uses bun\n# prefers strict ts\n/new\n/exit\n"]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([p.exited, new Response(p.stderr).text()]);
    expect(code).toBe(0);
    expect(stderr).toContain("Mode: readonly");
    expect(stderr).toContain("Mode: edits");
    expect(stderr).toContain("Conversation cleared.");
    const mem = await readFile(path.join(proj, ".lex", "memory.md"), "utf8");
    expect(mem).toContain("uses bun");
    expect(mem).toContain("prefers strict ts");
  });
});
