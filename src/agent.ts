// The whole loop: a ToolLoopAgent plus a streaming turn runner.
import { ToolLoopAgent, isStepCount, pruneMessages } from "ai";
import type { ModelMessage, TextStreamPart, Tool, ToolSet } from "ai";
import type { ResolvedModel, TurnUsage } from "./types.ts";
import { redact } from "./auth.ts";

export type LexAgent = ToolLoopAgent<never, Record<string, Tool>>;
export type Chunk = TextStreamPart<ToolSet>;

export function createAgent(o: {
  model: ResolvedModel;
  tools: Record<string, Tool>;
  instructions: string;
  maxSteps?: number;
  /** Hot-swap: read before every step, so a model switched mid-turn takes over at the next step. */
  currentModel?: () => ResolvedModel;
  /** Called with the model spec each step runs on. */
  onStepModel?: (spec: string) => void;
}): LexAgent {
  return new ToolLoopAgent({
    model: o.model.model,
    instructions: o.instructions,
    tools: o.tools,
    stopWhen: isStepCount(o.maxSteps ?? 25),
    // Run a step's tool calls one at a time, in the order the model issued them, so "edit, then run
    // the tests" means exactly that (parallel execution let the test run see the old file).
    toolCallConcurrency: 1,
    prepareStep: ({ initialMessages, responseMessages }) => {
      const m = o.currentModel?.() ?? o.model;
      o.onStepModel?.(m.spec);
      return { model: m.model, messages: contextFor(initialMessages, responseMessages) };
    },
  });
}

/** Past this size (in JSON chars, roughly 4 per token) the current turn's older tool output is pruned too. */
const TURN_BUDGET_CHARS = 400_000;

/**
 * Context hygiene, run before every step:
 * - earlier turns keep their conversation text but drop tool call/result bodies (stale, and the bulk of the tokens);
 * - the current turn keeps everything, so the model never forgets a file it read two steps ago,
 *   unless it grows past the budget, in which case only its last 10 messages keep tool bodies.
 */
export function contextFor(history: ModelMessage[], turn: ModelMessage[]): ModelMessage[] {
  const past = compactHistory(history);
  const current = JSON.stringify(turn).length > TURN_BUDGET_CHARS
    ? pruneMessages({ messages: turn, toolCalls: "before-last-10-messages", emptyMessages: "remove" })
    : turn;
  return [...past, ...current];
}

const short = (v: unknown, n: number) => {
  const s = (typeof v === "string" ? v : JSON.stringify(v) ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
};

/**
 * Earlier turns: replace each tool call and its result with a one-line note
 * ("[edit src/a.ts → Edited src/a.ts (+1 −1).]"), so the model remembers what it did
 * without paying for full file contents and command output again.
 */
export function compactHistory(messages: ModelMessage[]): ModelMessage[] {
  const results = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "tool") continue;
    for (const p of m.content) {
      if (p.type !== "tool-result") continue;
      const out = p.output as { type?: string; value?: unknown; reason?: string } | undefined;
      const value = out && "value" in out ? out.value : out?.type === "execution-denied" ? (out.reason ?? "denied") : out;
      const text = value === undefined ? "" : typeof value === "string" ? value : (JSON.stringify(value) ?? "");
      if (text) results.set(p.toolCallId, short(text.split("\n")[0], 120));
    }
  }
  const out: ModelMessage[] = [];
  for (const m of messages) {
    if (m.role === "tool") continue;
    if (m.role !== "assistant" || typeof m.content === "string") { out.push(m); continue; }
    const content = m.content.flatMap((p) => {
      if (p.type === "tool-call") {
        const input = p.input as Record<string, unknown> | undefined;
        const arg = input?.path ?? input?.command ?? input?.pattern ?? input?.description ?? input?.fact ?? input?.name ?? "";
        const result = results.get(p.toolCallId);
        return [{ type: "text" as const, text: `[${p.toolName}${arg ? ` ${short(arg, 80)}` : ""}${result ? ` → ${result}` : ""}]` }];
      }
      if (p.type === "tool-result" || p.type === "reasoning") return [];
      return [p];
    });
    if (content.length) out.push({ ...m, content });
  }
  return out;
}

export interface TurnResult {
  responseMessages: ModelMessage[];
  text: string;
  usage: TurnUsage;
  aborted: boolean;
}

/** Stream one user turn (the full history in, new response messages out). */
export async function runTurn(
  agent: LexAgent,
  messages: ModelMessage[],
  o: { signal?: AbortSignal; onChunk?: (c: Chunk) => void } = {},
): Promise<TurnResult> {
  const start = Date.now();
  const usage: TurnUsage = { steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, ms: 0 };
  let error: unknown;
  let aborted = false;

  if (o.signal?.aborted) {
    usage.ms = Date.now() - start;
    return { responseMessages: [], text: "", usage, aborted: true };
  }

  let result: Awaited<ReturnType<LexAgent["stream"]>> | undefined;
  try {
    result = await agent.stream({ messages, abortSignal: o.signal });
    for await (const c of result.fullStream) {
      o.onChunk?.(c);
      if (c.type === "tool-call") usage.toolCalls++;
      else if (c.type === "finish-step") {
        usage.steps++;
        usage.inputTokens += c.usage.inputTokens ?? 0;
        usage.outputTokens += c.usage.outputTokens ?? 0;
        // Speed only counts steps that streamed long enough to time: a step that is just a tool call
        // arrives in one burst, and dividing by ~0s would report thousands of tokens/second.
        const out = c.usage.outputTokens ?? 0, tps = c.performance?.outputTokensPerSecond;
        const ms = out && tps ? (out / tps) * 1000 : 0;
        if (out >= 20 && ms >= 250) {
          usage.genMs = (usage.genMs ?? 0) + ms;
          usage.genTokens = (usage.genTokens ?? 0) + out;
        }
      } else if (c.type === "abort") aborted = true;
      else if (c.type === "error") error ??= c.error;
    }
  } catch (e) {
    if (o.signal?.aborted) aborted = true;
    else error ??= e;
  }
  usage.ms = Date.now() - start;

  if (aborted || o.signal?.aborted) {
    // Keep whatever finished before the abort so history stays consistent.
    const responseMessages = result ? await Promise.resolve(result.responseMessages).catch(() => []) : [];
    return { responseMessages, text: "", usage, aborted: true };
  }
  if (error || !result) throw new Error(redact(errorMessage(error ?? "stream failed")));

  const [responseMessages, text] = await Promise.all([result.responseMessages, result.text]);
  return { responseMessages, text, usage, aborted: false };
}

/**
 * After an abort, the last assistant message can hold tool calls that never got a result.
 * Providers reject such history, so drop those calls (and any message left empty).
 */
export function dropDanglingToolCalls(messages: ModelMessage[]): ModelMessage[] {
  const answered = new Set<string>();
  for (const m of messages) {
    if (m.role === "tool") for (const p of m.content) if (p.type === "tool-result") answered.add(p.toolCallId);
  }
  const out: ModelMessage[] = [];
  for (const m of messages) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      const content = m.content.filter((p) => p.type !== "tool-call" || answered.has(p.toolCallId));
      if (content.length) out.push({ ...m, content });
    } else {
      out.push(m);
    }
  }
  return out;
}

function errorMessage(e: unknown): string {
  if (e instanceof Error) {
    const status = (e as { statusCode?: number }).statusCode;
    return status ? `${e.message} (HTTP ${status})` : e.message;
  }
  return String(e);
}
