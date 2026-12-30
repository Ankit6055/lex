#!/usr/bin/env node
import { parseArgs } from "node:util";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import pc from "picocolors";
import pkg from "../package.json" with { type: "json" };
import type { ApprovalMode } from "./types.ts";
import { ModelError, NoKeyError, noKeyMessage, lexCommand, listAvailable } from "./models.ts";
import { LoginCancelledError, login, redact } from "./auth.ts";
import { createRenderer } from "./render.ts";
import { closeIO, createIO, startSpinner, stopSpinner, writeWhenIdle } from "./io.ts";
import { createApprover } from "./approval.ts";
import { createSession } from "./session.ts";
import { BUILTIN_PROVIDERS } from "./providers.ts";
import { runRepl } from "./repl.ts";
import { runCompare } from "./compare.ts";

// Provider-compat warnings (e.g. one lab's message parts dropped after a /model swap) are harmless
// and would clutter the terminal, so the SDK's warning logger is turned off.
(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

const HELP = `lex ${pkg.version}: a minimal, open-source AI coding harness

Usage
  lex                              interactive session in the current directory
  lex "fix the failing test"       one-shot: run, print, exit
  lex compare --models a,b "task"  same task on several models (omit --models to pick them)
  lex login [provider]             save an API key (or: echo $KEY | lex login <provider>)
  lex models                       list models your keys can reach

Options
  -m, --model <spec>   provider:model (e.g. gateway:openai/gpt-6.2-sol, groq:openai/gpt-oss-120b,
                       ollama:qwen3:8b), a provider name for its default (e.g. deepseek), or a
                       bare id (claude-opus-5-5, gemini-4-neon, grok-4.7, zai/glm-5.3)
      --yolo           allow every bash/write/edit without asking
      --readonly       refuse writes, edits and non-safe bash
      --cwd <dir>      project root (default: current directory)
      --max-steps <n>  tool-loop step cap (default 25)
      --check <cmd>    compare: pass/fail command run in each copy (default: npm test if defined)
      --diff           compare: print full diffs for each model
  -v, --version
  -h, --help

Providers (bring your own key: set the env var, or run \`lex login\`)
${BUILTIN_PROVIDERS.map((p) => `  ${p.id.padEnd(12)} ${(p.env ?? "(local, no key)").padEnd(22)} ${p.label}`).join("\n")}
Add any OpenAI-compatible endpoint in ~/.lex/config.json:
  { "providers": { "vllm": { "baseURL": "http://localhost:8000/v1", "models": ["qwen3"] } } }`;

function fail(msg: string, code = 1): never {
  process.stderr.write(pc.red(redact(msg)) + "\n");
  process.exit(code);
}

async function oneShot(o: { root: string; prompt: string; model?: string; mode: ApprovalMode; maxSteps?: number }) {
  const io = createIO();
  const make = (model = o.model) => createSession({ root: o.root, io, approver: createApprover(io, o.mode), model, maxSteps: o.maxSteps });
  let session: Awaited<ReturnType<typeof make>>;
  try {
    session = await make();
  } catch (e) {
    if (!(e instanceof NoKeyError && process.stdin.isTTY)) { closeIO(); throw e; }
    // First run with no key in a terminal: log in, then run the prompt.
    process.stderr.write(pc.yellow("No API key yet. Pick a provider and paste your key to get started (ctrl+c to cancel).\n"));
    try {
      const providerId = await login(io);
      session = await make(o.model ?? providerId);
    } catch (err) {
      closeIO();
      if (err instanceof LoginCancelledError) {
        process.stderr.write(pc.dim(err.message) + "\n");
        return 130;
      }
      throw err;
    }
  }
  const controller = new AbortController();
  const onSigint = () => {
    if (controller.signal.aborted) process.exit(130);
    controller.abort();
  };
  process.on("SIGINT", onSigint);

  const renderer = createRenderer({ spinner: { start: startSpinner, stop: stopSpinner }, writeErr: writeWhenIdle });
  try {
    const turn = await session.turn(o.prompt, { signal: controller.signal, onChunk: renderer.onChunk });
    renderer.footer(turn.usage, session.model.spec);
    return turn.aborted ? 130 : 0;
  } finally {
    stopSpinner();
    process.off("SIGINT", onSigint);
    closeIO();
  }
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        model: { type: "string", short: "m" },
        models: { type: "string" },
        yolo: { type: "boolean" },
        readonly: { type: "boolean" },
        cwd: { type: "string" },
        "max-steps": { type: "string" },
        diff: { type: "boolean" },
        check: { type: "string" },
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    fail(`${(e as Error).message}\nRun lex --help for usage.`);
  }
  const { values: v, positionals } = parsed;

  if (v.version) return void console.log(pkg.version), 0;
  if (v.help) return void console.log(HELP), 0;
  if (v.yolo && v.readonly) fail("--yolo and --readonly can't be used together.");

  const mode: ApprovalMode = v.yolo ? "yolo" : v.readonly ? "readonly" : "ask";
  let maxSteps: number | undefined;
  if (v["max-steps"] !== undefined) {
    const raw = v["max-steps"].trim();
    if (!/^[1-9]\d*$/.test(raw)) fail("--max-steps must be a positive integer.");
    maxSteps = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(maxSteps) || !(maxSteps > 0)) fail("--max-steps must be a positive integer.");
  }
  let root: string;
  try {
    root = await realpath(path.resolve(v.cwd ?? process.cwd()));
    if (!(await stat(root)).isDirectory()) fail(`Not a directory: ${v.cwd ?? root}`);
  } catch {
    fail(`No such directory: ${v.cwd ?? process.cwd()}`);
  }

  const [sub, ...rest] = positionals;
  switch (sub) {
    case "login": {
      // lex login [provider]; a key piped on stdin is saved without any prompt.
      const providerId = rest[0];
      try {
        if (!process.stdin.isTTY) {
          if (!providerId) fail(`Usage: echo "$YOUR_KEY" | ${lexCommand()} login <provider>   (e.g. gateway, anthropic, openai)`);
          let key = "";
          for await (const chunk of process.stdin) key += chunk;
          await login(createIO(), { providerId, key });
        } else {
          await login(createIO(), { providerId });
        }
        return 0;
      } catch (e) {
        if (e instanceof LoginCancelledError) {
          process.stderr.write(pc.dim(e.message) + "\n");
          return 130;
        }
        throw e;
      } finally {
        closeIO();
      }
    }
    case "models": {
      const models = await listAvailable();
      if (!models.length) fail(noKeyMessage());
      for (const m of models) console.log(m.spec);
      return 0;
    }
    case "compare": {
      let models = (v.models ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (!rest.length) fail('Usage: lex compare --models a,b "task"');
      if (!models.length && process.stdin.isTTY && process.stdout.isTTY) {
        const { pickModels } = await import("./ui/app.ts");
        models = (await pickModels()) ?? [];
        if (!models.length) return 0;
      }
      if (models.length < 2) fail('Usage: lex compare --models a,b "task" (pick at least two models)');
      await runCompare({ root, models, task: rest.join(" "), diff: v.diff, maxSteps, check: v.check });
      return 0;
    }
  }

  if (!positionals.length) {
    await runRepl({ root, model: v.model, mode, maxSteps });
    return 0;
  }
  return oneShot({ root, prompt: positionals.join(" "), model: v.model, mode, maxSteps });
}

main().then(
  (code) => process.exit(code),
  (e) => fail(e instanceof ModelError ? e.message : `Error: ${e instanceof Error ? e.message : String(e)}`),
);
