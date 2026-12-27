import * as vscode from 'vscode';
import { createHash } from 'crypto';
import { execFile } from 'child_process';
import * as path from 'path';
import { promisify } from 'util';
import { AnythingLLMClient, AnythingLLMError } from './anythingllmClient';
import {
  executeTool,
  toNativeToolDefinitions,
  validateToolArguments,
  type ToolContext,
  type ToolProgressFn,
} from './agentTools';
import { Config } from './config';
import { Logger } from './logger';
import type {
  AgentEventHandler,
  AgentPlan,
  AgentStep,
  AgentStepStatus,
  AgentToolName,
  ChatStreamChunk,
  NativeToolCall,
} from './types';

/**
 * Tier 3 — Agentic mode (v0.3.0).
 *
 * Supports four planner strategies:
 *   1. 'heuristic' — pattern-match intent from the goal (fast, deterministic)
 *   2. 'llm'        — ask the LLM to produce a JSON plan (for complex goals)
 *   3. 'react'      — ReAct loop: Reason → Act → Observe → repeat until the goal is met or maxIterations is hit (default)
 *   4. 'native'     — use AnythingLLM's native function-calling API (if the model supports it)
 *
 * The tool registry lives in agentTools.ts (11 tools + vector_search).
 */

const MAX_ITERATIONS_DEFAULT = 5;
const MAX_ITERATIONS_LIMIT = 20;
const MAX_FORMAT_RETRIES = 2;
const MAX_STEPS_TOTAL = 25;
const MAX_CHARS_PER_OBSERVATION = 8_000;
const MAX_OBSERVATION_CONTEXT_CHARS = 24_000;
const MAX_OBSERVATIONS = 30;
const execFileAsync = promisify(execFile);

export type { AgentStepStatus, AgentToolName };

export interface RuntimeCapabilities {
  platform: NodeJS.Platform;
  shell: string;
  comSpec?: string;
  pwsh?: string;
  powershell?: string;
}

export interface AgentRunOptions {
  strategy?: 'heuristic' | 'llm' | 'react' | 'native';
  maxIterations?: number;
  threadSlug?: string;
  /** MCP call function (from the MCP client) */
  mcpCall?: ToolContext['mcpCall'];
}

interface AgentContext {
  workspaceSlug: string;
  threadSlug: string;
  goal: string;
  editorContext?: { label: string; content: string; language: string };
  accumulatedSources: Array<{ title?: string; source: string; text?: string }>;
  accumulatedObservations: string[];
  abortSignal?: AbortSignal;
  iteration: number;
  terminationReason?: 'loop_detected';
  capabilities: RuntimeCapabilities;
  failureGuards: ReActFailureGuards;
  tokensIn: number;
  tokensOut: number;
  toolContext: ToolContext;
}

interface ReActAction {
  toolName: string;
  argsStr?: string;
}

type ReActArgumentsResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string };

export interface SuccessfulTerminalExecEntry {
  iteration: number;
  emptyStdout: boolean;
}

export function normalizeMaxIterations(value: number | undefined, fallback = MAX_ITERATIONS_DEFAULT): number {
  const iterations = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(Math.max(iterations, 1), MAX_ITERATIONS_LIMIT);
}

async function findExecutable(name: string): Promise<string | undefined> {
  try {
    const lookup = process.platform === 'win32' ? 'where.exe' : 'which';
    const { stdout } = await execFileAsync(lookup, [name], { timeout: 1_500, windowsHide: true });
    const resolved = String(stdout).split(/\r?\n/, 1)[0]?.trim();
    return resolved || undefined;
  } catch {
    return undefined;
  }
}

export async function probeRuntimeCapabilities(): Promise<RuntimeCapabilities> {
  const comSpec = process.env.ComSpec || undefined;
  const [pwsh, powershell] = await Promise.all([
    findExecutable('pwsh'),
    findExecutable('powershell'),
  ]);
  const shell = comSpec
    ? `${comSpec} (ComSpec)`
    : process.platform === 'win32'
      ? 'Node default Windows shell'
      : '/bin/sh (Node default)';
  return { platform: process.platform, shell, comSpec, pwsh, powershell };
}

export function formatRuntimeCapabilities(capabilities: RuntimeCapabilities): string {
  const executable = (name: string, location?: string) =>
    `${name}: ${location ? `available (${location})` : 'unavailable'}`;
  return [
    `Platform: ${capabilities.platform}; terminal shell: ${capabilities.shell}.`,
    executable('pwsh', capabilities.pwsh),
    executable('powershell', capabilities.powershell),
    'Use syntax for the detected shell; do not invent command prefixes or invoke unavailable PowerShell binaries. Never use "invoke pwsh" or "sudo" on Windows. Do not use "mkdir -p" with cmd.exe.',
  ].join(' ');
}

function fileWriteKey(args: Record<string, unknown>): string | undefined {
  const normalizedPath = filePathKey(args);
  const contentHash = fileContentHash(args.content);
  return normalizedPath && contentHash ? `${normalizedPath}\0${contentHash}` : undefined;
}

function filePathKey(args: Record<string, unknown>): string | undefined {
  if (typeof args.path !== 'string') return undefined;
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
  const resolvedPath = path.resolve(root, args.path);
  return process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
}

function fileContentHash(content: unknown): string | undefined {
  if (typeof content !== 'string') return undefined;
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function normalizeReadOnlyCallArgs(args: Record<string, unknown>): string {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
          .map(([key, entry]) => [key, normalize(entry)])
      );
    }
    return value;
  };
  return JSON.stringify(normalize(args));
}

export function normalizeTerminalCommandKey(command: string): string {
  return command.trim().replace(/\s+/g, ' ');
}

export function normalizeTerminalVariantKey(command: string): string {
  const tokens = command.match(/"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|\S+/g) ?? [];
  if (tokens.length === 0) return '';
  if (tokens[0] === '&') tokens.shift();
  const executableToken = tokens.shift();
  if (!executableToken) return normalizeTerminalCommandKey(command);
  const executable = executableToken.replace(/^(['"])(.*)\1$/, '$2');
  const executableName = executable.split(/[\\/]/).pop()?.toLowerCase();
  if (!executableName || !['powershell', 'powershell.exe', 'pwsh', 'pwsh.exe'].includes(executableName)) {
    return normalizeTerminalCommandKey(command);
  }

  const normalizedArgs: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const argument = tokens[index].replace(/^(['"])(.*)\1$/, '$2');
    if (/^-(?:noprofile|nop)$/i.test(argument)) continue;
    const executionPolicy = /^-(?:executionpolicy|ep)(?:=(.*))?$/i.exec(argument);
    if (executionPolicy) {
      if (executionPolicy[1] === undefined && index + 1 < tokens.length) index++;
      continue;
    }

    const fileSwitch = /^-file(?:=(.*))?$/i.exec(argument);
    if (fileSwitch) {
      normalizedArgs.push('-file');
      let target = fileSwitch[1];
      if (target === undefined && index + 1 < tokens.length) {
        target = tokens[++index].replace(/^(['"])(.*)\1$/, '$2');
      }
      if (target !== undefined) {
        const normalizedTarget = path.posix.normalize(target.replace(/\\/g, '/'));
        normalizedArgs.push(/\s/.test(normalizedTarget) ? JSON.stringify(normalizedTarget) : normalizedTarget);
      }
      continue;
    }
    normalizedArgs.push(tokens[index]);
  }

  return normalizeTerminalCommandKey(['powershell', ...normalizedArgs].join(' '));
}

export function hasEmptyTerminalStdout(output: string, structured: unknown): boolean {
  if (structured && typeof structured === 'object' && !Array.isArray(structured) &&
      'stdoutEmpty' in structured && structured.stdoutEmpty === true) {
    return true;
  }
  const marker = /(?:^|\r?\n)STDOUT:\s*/i.exec(output);
  if (!marker) return true;
  const rest = output.slice(marker.index + marker[0].length);
  const stdout = rest.split(/\r?\n(?:STDERR:|Exit code:)/i, 1)[0].trim();
  return stdout.length === 0 || /^\(empty\)$/i.test(stdout);
}

export class ReActFailureGuards {
  private readonly failedCommands = new Set<string>();
  private readonly failedWrites = new Set<string>();
  private readonly failedReadOnlyCalls = new Set<string>();
  private readonly lastKnownFileHashes = new Map<string, string>();

  getRepeatFailureHint(toolName: string, args: Record<string, unknown>): string | undefined {
    if (['list_directory', 'file_read', 'grep_search'].includes(toolName) &&
        this.failedReadOnlyCalls.has(`${toolName}:${normalizeReadOnlyCallArgs(args)}`)) {
      return `Repeated identical ${toolName} call skipped after it failed. Change the arguments or inspect the cause before retrying.`;
    }
    if (toolName === 'terminal_exec' && typeof args.command === 'string' && this.failedCommands.has(args.command)) {
      return 'Repeated identical terminal_exec call skipped after it failed. Change the command or use another tool.';
    }
    if (toolName === 'file_write') {
      const key = fileWriteKey(args);
      if (key && this.failedWrites.has(key)) {
        return 'Repeated file_write skipped because the same path and content already failed. Change the content/path or investigate the failure before retrying.';
      }
      const filePath = filePathKey(args);
      const contentHash = fileContentHash(args.content);
      if (filePath && contentHash && this.lastKnownFileHashes.get(filePath) === contentHash) {
        return 'file_write skipped as a no-op: the file already contains this exact content. Move to the next step or make a different edit.';
      }
    }
    return undefined;
  }

  recordFailure(toolName: string, args: Record<string, unknown>): void {
    if (toolName === 'terminal_exec' && typeof args.command === 'string') {
      this.failedCommands.add(args.command);
    } else if (toolName === 'file_write') {
      const key = fileWriteKey(args);
      if (key) this.failedWrites.add(key);
    } else if (['list_directory', 'file_read', 'grep_search'].includes(toolName)) {
      this.failedReadOnlyCalls.add(`${toolName}:${normalizeReadOnlyCallArgs(args)}`);
    }
  }

  clearReadOnlyFailures(): void {
    this.failedReadOnlyCalls.clear();
  }

  recordSuccess(toolName: string, args: Record<string, unknown>, structured?: unknown): void {
    if (toolName === 'file_write') {
      this.failedCommands.clear();
      const filePath = filePathKey(args);
      const contentHash = fileContentHash(args.content);
      if (filePath && contentHash) this.lastKnownFileHashes.set(filePath, contentHash);
    } else if (toolName === 'file_read' && structured && typeof structured === 'object' && !Array.isArray(structured)) {
      const filePath = filePathKey(args);
      const contentHash = 'contentHash' in structured ? structured.contentHash : undefined;
      if (filePath && typeof contentHash === 'string') this.lastKnownFileHashes.set(filePath, contentHash);
    }
  }
}

export function getCommandPrefixGuard(command: string, capabilities: RuntimeCapabilities): string | undefined {
  if (/^\s*invoke\s+pwsh(?:\.exe)?\b/i.test(command)) {
    return 'Command blocked: "invoke pwsh" is not a valid shell prefix. Use a detected PowerShell executable directly, or use the active shell syntax.';
  }
  if (capabilities.platform === 'win32' && /^\s*sudo(?:\.exe)?(?:\s|$)/i.test(command)) {
    return 'Command blocked: sudo is not available in the detected Windows shell. Use an authorized Windows command without sudo.';
  }
  const usesCmd = capabilities.platform === 'win32' && (
    capabilities.comSpec
      ? /(?:^|[\\/])cmd(?:\.exe)?$/i.test(capabilities.comSpec)
      : capabilities.shell === 'Node default Windows shell'
  );
  if (usesCmd && /^\s*mkdir\s+-p(?:\s|$)/i.test(command)) {
    return 'Command blocked: mkdir -p is not cmd.exe syntax. Use mkdir with a Windows path, or a detected PowerShell executable.';
  }
  return undefined;
}

export function appendBoundedObservation(
  observations: string[],
  observation: string,
  maxChars = MAX_OBSERVATION_CONTEXT_CHARS,
  maxItems = MAX_OBSERVATIONS
): void {
  observations.push(truncateObservation(observation, MAX_CHARS_PER_OBSERVATION));
  while (observations.length > maxItems || observations.reduce((total, entry) => total + entry.length, 0) > maxChars) {
    if (observations.length <= 1) {
      observations[0] = truncateObservation(observations[0], maxChars);
      break;
    }
    observations.shift();
  }
}

export function extractReActContent(text: string): { actionText: string; reasoning: string } {
  const reasoningParts: string[] = [];
  let actionText = text.replace(/<think\b[^>]*>([\s\S]*?)(?:<\/think>|$)/gi, (_match, content: string) => {
    const reasoning = content.trim();
    if (reasoning) reasoningParts.push(reasoning);
    return '';
  }).replace(/<\/think>/gi, '');
  const thoughtMatch = actionText.match(/^\s*THOUGHT:\s*([\s\S]*?)(?=\n\s*(?:ACTION:|FINAL_ANSWER:)|$)/i);
  if (thoughtMatch) {
    const reasoning = thoughtMatch[1].trim();
    if (reasoning) reasoningParts.push(reasoning);
    actionText = actionText.slice(0, thoughtMatch.index) + actionText.slice((thoughtMatch.index ?? 0) + thoughtMatch[0].length);
  }
  return { actionText: actionText.trim(), reasoning: reasoningParts.join('\n\n') };
}

export function parseReActAction(thought: string): ReActAction | null {
  thought = extractReActContent(thought).actionText;
  const actionMatch = thought.match(/ACTION:\s*(\w+)\s*(\()?/i);
  if (!actionMatch) {
    return null;
  }

  const toolName = actionMatch[1].trim();
  if (!actionMatch[2]) {
    return { toolName };
  }

  const openParenIndex = (actionMatch.index ?? 0) + actionMatch[0].lastIndexOf('(');
  let depth = 1;
  let inString = false;
  let escaped = false;

  for (let i = openParenIndex + 1; i < thought.length; i++) {
    const char = thought[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === '(') {
      depth++;
    } else if (char === ')') {
      depth--;
      if (depth === 0) {
        const argsStr = thought.slice(openParenIndex + 1, i).trim();
        return { toolName, argsStr: argsStr || undefined };
      }
    }
  }

  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function fallbackArgsForTool(toolName: string, query: string): Record<string, unknown> {
  if (!query) {
    return {};
  }
  switch (toolName) {
    case 'vector_search':
      return { query };
    case 'file_read':
    case 'open_file':
    case 'list_directory':
      return { path: query };
    case 'grep_search':
      return { pattern: query };
    default:
      return {};
  }
}

function invalidReActJsonError(toolName: string, error: unknown, stringified = false): string {
  const detail = error instanceof Error && error.message
    ? ` ${error.message.slice(0, 180)}`
    : '';
  return `Invalid ${stringified ? 'JSON-stringified' : 'JSON'} arguments for ${toolName}.${detail} Escape backslashes as \\\\ (or use / for Windows paths) and inner double quotes as \\" in JSON strings.`;
}

export function decodeReActArguments(
  toolName: string,
  argsStr: string | undefined,
  fallbackQuery: string
): ReActArgumentsResult {
  let args: Record<string, unknown>;

  if (!argsStr) {
    args = fallbackArgsForTool(toolName, fallbackQuery);
  } else {
    let decoded: unknown;
    try {
      decoded = JSON.parse(argsStr);
    } catch (error) {
      return { ok: false, error: invalidReActJsonError(toolName, error) };
    }

    if (typeof decoded === 'string') {
      try {
        decoded = JSON.parse(decoded);
      } catch (error) {
        return { ok: false, error: invalidReActJsonError(toolName, error, true) };
      }
    }

    if (!isPlainObject(decoded)) {
      return { ok: false, error: `Arguments for ${toolName} must be a JSON object.` };
    }
    args = { ...decoded };
  }

  const validationError = validateToolArguments(toolName, args);
  if (validationError) {
    return { ok: false, error: validationError };
  }
  return { ok: true, args };
}

export function truncateObservation(text: string, maxChars = MAX_CHARS_PER_OBSERVATION): string {
  if (text.length <= maxChars) {
    return text;
  }

  const marker = '\n...[middle truncated]...\n';
  if (maxChars <= marker.length) {
    return text.slice(-maxChars);
  }
  const available = maxChars - marker.length;
  const headLength = Math.floor(available / 3);
  const tailLength = available - headLength;
  return `${text.slice(0, headLength)}${marker}${text.slice(-tailLength)}`;
}

export function formatObservationContext(
  observations: string[],
  maxChars = MAX_OBSERVATION_CONTEXT_CHARS
): string {
  const retained: string[] = [];
  let remaining = maxChars;

  for (let index = observations.length - 1; index >= 0; index--) {
    const separatorLength = retained.length > 0 ? 2 : 0;
    const available = remaining - separatorLength;
    if (available <= 0) {
      break;
    }

    const observation = observations[index];
    const entry = observation.length <= available
      ? observation
      : truncateObservation(observation, available);
    retained.push(entry);
    remaining -= entry.length + separatorLength;
    if (entry.length < observation.length) {
      break;
    }
  }

  return retained.reverse().join('\n\n');
}

export class Agent {
  constructor(private client: AnythingLLMClient) {}

  /**
   * Run the agent loop.
   */
  async run(
    workspaceSlug: string,
    goal: string,
    onEvent: AgentEventHandler,
    abortSignal?: AbortSignal,
    options: AgentRunOptions = {}
  ): Promise<void> {
    if (!workspaceSlug) {
      onEvent({ type: 'error', payload: { message: 'No workspace selected.' } });
      return;
    }
    if (!goal.trim()) {
      onEvent({ type: 'error', payload: { message: 'Agent goal cannot be empty.' } });
      return;
    }

    const strategy = options.strategy ?? this.getDefaultStrategy();
    const maxIterations = normalizeMaxIterations(options.maxIterations ?? this.getDefaultMaxIterations());
    const capabilities = await probeRuntimeCapabilities();

    const ctx: AgentContext = {
      workspaceSlug,
      threadSlug: options.threadSlug ?? 'default',
      goal: goal.trim(),
      editorContext: this.getActiveEditorContext(),
      accumulatedSources: [],
      accumulatedObservations: [],
      abortSignal,
      iteration: 0,
      capabilities,
      failureGuards: new ReActFailureGuards(),
      tokensIn: 0,
      tokensOut: 0,
      toolContext: {
        workspaceSlug,
        client: this.client,
        signal: abortSignal,
        shell: capabilities.comSpec,
        mcpCall: options.mcpCall,
      },
    };

    try {
      onEvent({
        type: 'plan_created',
        payload: {
          strategy,
          maxIterations,
          goal: ctx.goal,
        },
      });

      switch (strategy) {
        case 'react':
          await this.runReActLoop(ctx, onEvent, maxIterations);
          break;
        case 'llm':
          await this.runLlmPlannerLoop(ctx, onEvent);
          break;
        case 'native':
          await this.runNativeFunctionCallingLoop(ctx, onEvent);
          break;
        case 'heuristic':
        default:
          await this.runHeuristicLoop(ctx, onEvent);
          break;
      }

      if (abortSignal?.aborted) {
        onEvent({
          type: 'error',
          payload: {
            message: 'Agent stream aborted.',
            reason: 'stream_aborted',
            tokensIn: ctx.tokensIn,
            tokensOut: ctx.tokensOut,
          },
        });
        return;
      }

      onEvent({
        type: 'done',
        payload: {
          sourcesCount: ctx.accumulatedSources.length,
          iterations: ctx.iteration,
          strategy,
          reason: ctx.terminationReason ?? 'completed',
          tokensIn: ctx.tokensIn,
          tokensOut: ctx.tokensOut,
        },
      });
    } catch (err) {
      Logger.error('Agent loop error', err);
      const msg = err instanceof Error ? err.message : String(err);
      const reason = abortSignal?.aborted
        ? 'stream_aborted'
        : err instanceof AnythingLLMError && err.status === 408
          ? 'timeout'
          : 'failed';
      onEvent({
        type: 'error',
        payload: {
          message: reason === 'timeout' ? `Agent request timed out: ${msg}` : msg,
          reason,
          tokensIn: ctx.tokensIn,
          tokensOut: ctx.tokensOut,
        },
      });
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Strategy 1: Heuristic planner (original, kept as fallback)
  // ─────────────────────────────────────────────────────────────────────────────

  private async runHeuristicLoop(ctx: AgentContext, onEvent: AgentEventHandler): Promise<void> {
    const plan = this.buildHeuristicPlan(ctx);
    onEvent({
      type: 'plan_updated',
      payload: {
        goal: plan.goal,
        steps: plan.steps.map((s) => this.stepToPublic(s)),
      },
    });

    for (const step of plan.steps) {
      if (ctx.abortSignal?.aborted) {
        return;
      }
      await this.executeStep(step, ctx, onEvent);
    }
  }

  private buildHeuristicPlan(ctx: AgentContext): AgentPlan {
    const goal = ctx.goal.toLowerCase();
    const steps: AgentStep[] = [];
    let stepId = 0;
    const nextId = () => `s${++stepId}`;

    const editorKeywords = ['file', 'code', 'this', 'current', 'active', 'editor', 'selection'];
    const wantsEditor = ctx.editorContext && editorKeywords.some((k) => goal.includes(k));
    if (wantsEditor && ctx.editorContext) {
      steps.push({
        id: nextId(),
        tool: 'read_editor',
        title: `Read editor context: ${ctx.editorContext.label}`,
        detail: `${ctx.editorContext.language} • ${ctx.editorContext.content.length} chars`,
        status: 'pending',
      });
    }

    const searchKeywords = ['search', 'doc', 'document', 'information', 'info', 'about', 'find', 'look up'];
    const wantsSearch = searchKeywords.some((k) => goal.includes(k));
    if (wantsSearch) {
      steps.push({
        id: nextId(),
        tool: 'vector_search',
        title: 'Search for relevant documents in the workspace',
        detail: `Query: "${this.extractQuery(ctx.goal)}"`,
        status: 'pending',
      });
    }

    const uploadKeywords = ['upload', 'add', 'embed', 'insert'];
    const wantsUpload = ctx.editorContext && uploadKeywords.some((k) => goal.includes(k));
    if (wantsUpload) {
      steps.push({
        id: nextId(),
        tool: 'upload_current',
        title: `Upload ${ctx.editorContext?.label} to the workspace`,
        status: 'pending',
      });
    }

    steps.push({
      id: nextId(),
      tool: 'chat',
      title: 'Generate the final answer with LLM + RAG',
      detail: 'Synthesize all accumulated context',
      status: 'pending',
    });

    steps.push({ id: nextId(), tool: 'finalize', title: 'Done', status: 'pending' });
    return { goal: ctx.goal, steps, strategy: 'heuristic' };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Strategy 2: LLM-based planner
  // ─────────────────────────────────────────────────────────────────────────────

  private async runLlmPlannerLoop(ctx: AgentContext, onEvent: AgentEventHandler): Promise<void> {
    const plan = await this.buildLlmPlan(ctx, onEvent);
    onEvent({
      type: 'plan_updated',
      payload: {
        goal: plan.goal,
        steps: plan.steps.map((s) => this.stepToPublic(s)),
      },
    });

    for (const step of plan.steps) {
      if (ctx.abortSignal?.aborted) {
        return;
      }
      await this.executeStep(step, ctx, onEvent);
    }
  }

  private async buildLlmPlan(ctx: AgentContext, onEvent: AgentEventHandler): Promise<AgentPlan> {
    const toolsList = ['vector_search', 'read_editor', 'upload_current', 'file_read', 'grep_search', 'run_diagnostics', 'web_fetch', 'git_status', 'list_directory'];
    const plannerPrompt = `You are an AI Agent planner. Given a user goal, return a JSON plan of tool calls.

Available tools: ${toolsList.join(', ')}

Goal: "${ctx.goal}"

Return STRICT JSON in this format (no prose, no markdown fence):
{
  "steps": [
    { "tool": "<tool_name>", "title": "<short title>", "detail": "<what to do>", "args": { "<arg>": "<value>" } }
  ]
}

Rules:
- Maximum 6 steps.
- The last step should always be "chat" (to synthesize the final answer).
- Use "read_editor" only if user references the active editor.
- Use "vector_search" if user asks about documents/information.
- Use specific tools (file_read, grep_search, run_diagnostics) when clearly needed.`;

    onEvent({ type: 'step_progress', payload: { stepId: 'planner', message: 'Asking the LLM to produce a plan...' } });

    let planJson = '';
    try {
      await this.client.streamChat(
        ctx.workspaceSlug,
        {
          message: plannerPrompt,
          mode: 'chat',
          threadSlug: ctx.threadSlug,
        },
        (chunk: ChatStreamChunk) => {
          this.captureChunkUsage(ctx, chunk);
          if (chunk.textResponse) planJson += chunk.textResponse;
        },
        ctx.abortSignal
      );
    } catch (err) {
      if (ctx.abortSignal?.aborted || (err instanceof AnythingLLMError && err.status === 408)) throw err;
      Logger.warn('LLM planner failed, falling back to heuristic', err);
      return this.buildHeuristicPlan(ctx);
    }

    // Try to parse JSON (be tolerant of ```json fences)
    const jsonStr = planJson.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    let parsed: { steps?: Array<{ tool: string; title: string; detail?: string; args?: Record<string, unknown> }> };
    try {
      parsed = JSON.parse(jsonStr);
    } catch {
      Logger.warn('LLM planner returned invalid JSON, falling back to heuristic');
      return this.buildHeuristicPlan(ctx);
    }

    const steps: AgentStep[] = (parsed.steps ?? []).slice(0, 6).map((s, i) => ({
      id: `s${i + 1}`,
      tool: (s.tool as AgentToolName) ?? 'chat',
      title: s.title || s.tool,
      detail: s.detail,
      status: 'pending' as AgentStepStatus,
      reasoning: `LLM-planned: ${s.tool}`,
      args: s.args,
    }));

    // Always ensure finalize at the end
    if (steps.length === 0 || steps[steps.length - 1].tool !== 'finalize') {
      steps.push({ id: `s${steps.length + 1}`, tool: 'finalize', title: 'Done', status: 'pending' });
    }

    return { goal: ctx.goal, steps, strategy: 'llm' };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Strategy 3: ReAct (Reason → Act → Observe → repeat)
  // ─────────────────────────────────────────────────────────────────────────────

  private parseReActAction(thought: string): ReActAction | null {
    return parseReActAction(thought);
  }

  private async runReActLoop(ctx: AgentContext, onEvent: AgentEventHandler, maxIterations: number): Promise<void> {
    let executedToolCount = 0;
    let formatRetries = 0;
    let consecutiveBlockedRepeatCalls = 0;
    const successfulReadOnlyCalls = new Map<string, number>();
    const successfulTerminalExecs = new Map<string, SuccessfulTerminalExecEntry>();
    const successfulTerminalVariants = new Map<string, SuccessfulTerminalExecEntry>();

    for (let iter = 1; iter <= maxIterations; iter++) {
      if (ctx.abortSignal?.aborted) {
        return;
      }
      if (iter > MAX_STEPS_TOTAL) {
        onEvent({ type: 'error', payload: { message: `Max total steps (${MAX_STEPS_TOTAL}) reached.` } });
        return;
      }

      ctx.iteration = iter;
      onEvent({ type: 'iteration', payload: { iteration: iter, maxIterations } });

      // 1. REASON: ask LLM what to do next given history of observations
      const prompt = this.buildReActPrompt(ctx, iter);
      let thought = '';

      const thoughtStep: AgentStep = {
        id: `iter${iter}-thought`,
        tool: 'plan',
        title: `Iterasi ${iter}: Berpikir`,
        status: 'running',
        iteration: iter,
      };
      onEvent({ type: 'step_start', payload: { stepId: thoughtStep.id, tool: 'plan', iteration: iter } });
      onEvent({ type: 'step_progress', payload: { stepId: thoughtStep.id, message: 'Reasoning...' } });

      try {
        await this.client.streamChat(
          ctx.workspaceSlug,
          { message: prompt, mode: 'chat', threadSlug: ctx.threadSlug },
          (chunk: ChatStreamChunk) => {
            if (ctx.abortSignal?.aborted) return;
            this.captureChunkUsage(ctx, chunk);
            if (chunk.textResponse) {
              thought += chunk.textResponse;
            }
            if (chunk.reasoningResponse) {
              onEvent({ type: 'thinking', payload: { text: chunk.reasoningResponse, iteration: iter } });
            }
          },
          ctx.abortSignal
        );
      } catch (err) {
        thoughtStep.status = 'failed';
        const msg = err instanceof Error ? err.message : String(err);
        onEvent({ type: 'step_failed', payload: { stepId: thoughtStep.id, tool: 'plan', error: msg } });
        throw err;
      }

      if (ctx.abortSignal?.aborted) return;
      const reactContent = extractReActContent(thought);
      if (reactContent.reasoning) {
        onEvent({ type: 'thinking', payload: { text: reactContent.reasoning, iteration: iter } });
      }

      thoughtStep.status = 'done';
      thoughtStep.result = thought.slice(0, 500);
      thoughtStep.endedAt = Date.now();
      thoughtStep.startedAt = thoughtStep.startedAt ?? Date.now();
      onEvent({ type: 'step_done', payload: { stepId: thoughtStep.id, tool: 'plan', result: thought.slice(0, 200), durationMs: 0 } });

      // Parse thought for ACTION
      const action = this.parseReActAction(reactContent.actionText);
      const finalAnswerMatch = reactContent.actionText.match(/FINAL_ANSWER\s*:/i);
      const finishMatch = reactContent.actionText.match(/FINAL_ANSWER\s*:/i) ||
        reactContent.actionText.match(/FINISH\s*$/i) ||
        reactContent.actionText.match(/^FINISH\s*$/im);

      const claimsFileChanges = /\b(?:created|modified|edited|updated|wrote|written|tested)\b[\s\S]{0,100}\b(?:files?|[\w./\\-]+\.[a-z0-9]{1,10})\b|\b(?:files?|[\w./\\-]+\.[a-z0-9]{1,10})\b[\s\S]{0,100}\b(?:created|modified|edited|updated|wrote|written|tested)\b/i
        .test(reactContent.actionText);
      const needsFormatRetry = executedToolCount === 0 && (
        (!action && !finishMatch) ||
        (Boolean(finalAnswerMatch) && (/```/.test(reactContent.actionText) || claimsFileChanges))
      );

      if (needsFormatRetry) {
        if (formatRetries < MAX_FORMAT_RETRIES && iter < maxIterations) {
          formatRetries++;
          appendBoundedObservation(
            ctx.accumulatedObservations,
            'Format correction: No tool was executed. Do not print code or a final answer in chat. Respond ONLY with THOUGHT: and a single ACTION: <tool_name>(<JSON args>) to start inspecting the workspace.'
          );
          continue;
        }

        onEvent({ type: 'token', payload: { text: thought } });
        return;
      }

      if (finishMatch || iter === maxIterations) {
        // 3. FINAL: synthesize answer from all observations
        onEvent({ type: 'step_progress', payload: { stepId: thoughtStep.id, message: 'Synthesizing final answer...' } });
        await this.synthesizeFinalAnswer(ctx, onEvent, reactContent.actionText);
        return;
      }

      if (!action) {
        // LLM didn't follow format — try synthesize anyway
        await this.synthesizeFinalAnswer(ctx, onEvent, reactContent.actionText);
        return;
      }

      const toolName = action.toolName.toLowerCase();
      const argsStr = action.argsStr;

      // 2. ACT: execute the chosen tool
      const actStep: AgentStep = {
        id: `iter${iter}-act`,
        tool: (toolName as AgentToolName) ?? 'chat',
        title: `Iterasi ${iter}: Eksekusi ${toolName}`,
        status: 'running',
        iteration: iter,
        reasoning: reactContent.reasoning.slice(0, 300),
      };
      onEvent({ type: 'step_start', payload: { stepId: actStep.id, tool: toolName, iteration: iter } });

      const decodedArgs = decodeReActArguments(toolName, argsStr, this.extractQuery(ctx.goal));
      const args = decodedArgs.ok ? decodedArgs.args : {};
      const readOnlyCallKey = decodedArgs.ok &&
        ['list_directory', 'file_read', 'grep_search'].includes(toolName)
        ? `${toolName}:${normalizeReadOnlyCallArgs(args)}`
        : undefined;
      const previousReadOnlyIteration = readOnlyCallKey
        ? successfulReadOnlyCalls.get(readOnlyCallKey)
        : undefined;
      const repeatedReadOnlyHint = previousReadOnlyIteration === undefined
        ? undefined
        : `Repeated read-only call skipped: ${toolName} with these arguments succeeded in iteration ${previousReadOnlyIteration}, and its result is unchanged. Move forward with file_read, file_write, or terminal_exec instead of re-listing/re-reading the same target.`;
      const normalizedCommandKey = decodedArgs.ok && toolName === 'terminal_exec' && typeof args.command === 'string'
        ? normalizeTerminalCommandKey(args.command)
        : undefined;
      const normalizedVariantKey = decodedArgs.ok && toolName === 'terminal_exec' && typeof args.command === 'string'
        ? normalizeTerminalVariantKey(args.command)
        : undefined;
      const previousExactTerminalCall = normalizedCommandKey
        ? successfulTerminalExecs.get(normalizedCommandKey)
        : undefined;
      const previousVariantTerminalCall = !previousExactTerminalCall && normalizedVariantKey
        ? successfulTerminalVariants.get(normalizedVariantKey)
        : undefined;
      const previousTerminalCall = previousExactTerminalCall ?? previousVariantTerminalCall;
      const repeatedTerminalHint = previousTerminalCall
        ? `Repeated terminal_exec skipped: this ${previousVariantTerminalCall ? 'equivalent command variant' : 'identical command'} already succeeded in iteration ${previousTerminalCall.iteration} with unchanged workspace state. ${previousTerminalCall.emptyStdout ? 'The command produced no output (its stdout was empty), so changing only the wrapper or path spelling will not produce output. ' : ''}Do not retry with wrapper or path spelling variants. Change the command meaningfully or edit workspace files with file_write before retrying.`
        : undefined;
      let result: {
        ok: boolean;
        output: string;
        sources?: Array<{ title?: string; source: string; text?: string }>;
        structured?: unknown;
      };
      const repeatFailureHint = decodedArgs.ok
        ? ctx.failureGuards.getRepeatFailureHint(toolName, args)
        : undefined;
      const commandPrefixGuard = decodedArgs.ok && toolName === 'terminal_exec' && typeof args.command === 'string'
        ? getCommandPrefixGuard(args.command, ctx.capabilities)
        : undefined;

      if (!decodedArgs.ok) {
        result = { ok: false, output: decodedArgs.error };
      } else if (repeatedReadOnlyHint) {
        result = { ok: false, output: repeatedReadOnlyHint };
      } else if (repeatedTerminalHint) {
        result = { ok: false, output: repeatedTerminalHint };
      } else if (repeatFailureHint || commandPrefixGuard) {
        result = { ok: false, output: repeatFailureHint ?? commandPrefixGuard ?? 'Tool call blocked.' };
      } else {
        onEvent({
          type: 'tool_call',
          payload: {
            stepId: actStep.id,
            tool: toolName,
            args,
            iteration: iter,
          },
        });

        const progress: ToolProgressFn = (msg) => {
          onEvent({ type: 'step_progress', payload: { stepId: actStep.id, message: msg, iteration: iter } });
        };
        executedToolCount++;
        if (toolName === 'file_write' || toolName === 'terminal_exec') {
          successfulReadOnlyCalls.clear();
          ctx.failureGuards.clearReadOnlyFailures();
        }
        result = await executeTool(toolName, args, ctx.toolContext, progress);
      }
      if (decodedArgs.ok && !result.ok && !repeatFailureHint && !commandPrefixGuard && !repeatedReadOnlyHint && !repeatedTerminalHint) {
        ctx.failureGuards.recordFailure(toolName, args);
      } else if (result.ok) {
        ctx.failureGuards.recordSuccess(toolName, args, result.structured);
      }

      if (!decodedArgs.ok || repeatedReadOnlyHint || repeatedTerminalHint || repeatFailureHint || commandPrefixGuard) {
        consecutiveBlockedRepeatCalls++;
      } else {
        consecutiveBlockedRepeatCalls = 0;
      }
      if (result.ok && readOnlyCallKey) {
        successfulReadOnlyCalls.set(readOnlyCallKey, iter);
      }
      if (result.ok && toolName === 'file_write') {
        successfulReadOnlyCalls.clear();
        successfulTerminalExecs.clear();
        successfulTerminalVariants.clear();
      }
      if (result.ok && normalizedCommandKey && normalizedVariantKey) {
        const entry: SuccessfulTerminalExecEntry = {
          iteration: iter,
          emptyStdout: hasEmptyTerminalStdout(result.output, result.structured),
        };
        successfulTerminalExecs.set(normalizedCommandKey, entry);
        successfulTerminalVariants.set(normalizedVariantKey, entry);
      }

      actStep.status = result.ok ? 'done' : 'failed';
      actStep.result = result.output.slice(0, 500);
      actStep.endedAt = Date.now();
      onEvent({
        type: result.ok ? 'step_done' : 'step_failed',
        payload: {
          stepId: actStep.id,
          tool: toolName,
          result: result.output.slice(0, 200),
          error: result.ok ? undefined : result.output,
          iteration: iter,
        },
      });
      onEvent({
        type: 'tool_result',
        payload: {
          stepId: actStep.id,
          tool: toolName,
          ok: result.ok,
          output: result.output,
          iteration: iter,
        },
      });

      if (result.sources && result.sources.length > 0) {
        for (const s of result.sources) ctx.accumulatedSources.push(s);
        onEvent({ type: 'sources', payload: { sources: ctx.accumulatedSources.map((s) => ({ title: s.title ?? s.source, source: s.source, text: s.text?.slice(0, 300) })) } });
      }

      // 3. OBSERVE: store observation for next iteration
      appendBoundedObservation(
        ctx.accumulatedObservations,
        `[Iteration ${iter}] Tool: ${toolName}\nArgs: ${JSON.stringify(args).slice(0, 500)}\nResult: ${truncateObservation(result.output)}`
      );

      if (consecutiveBlockedRepeatCalls >= 3) {
        ctx.terminationReason = 'loop_detected';
        appendBoundedObservation(
          ctx.accumulatedObservations,
          'Loop detected: stopped after three consecutive repeated calls. This is a partial-progress result; do not imply that unexecuted actions were completed.'
        );
        onEvent({
          type: 'step_progress',
          payload: { message: 'Loop detected after three repeated calls; synthesizing partial progress.' },
        });
        await this.synthesizeFinalAnswer(ctx, onEvent, '');
        return;
      }
    }

    // Hit max iterations — synthesize anyway
    onEvent({ type: 'step_progress', payload: { message: 'Max iterations reached, synthesizing final answer...' } });
    await this.synthesizeFinalAnswer(ctx, onEvent, '');
  }

  private buildReActPrompt(ctx: AgentContext, iter: number): string {
    const observationContext = formatObservationContext(ctx.accumulatedObservations);
    const observations = observationContext
      ? `\n\n--- PREVIOUS OBSERVATIONS ---\n${observationContext}`
      : '';

    const editorHint = ctx.editorContext
      ? `\nActive editor: ${ctx.editorContext.label} (${ctx.editorContext.language}, ${ctx.editorContext.content.length} chars)`
      : '\nNo active editor.';
    const capabilityHint = formatRuntimeCapabilities(ctx.capabilities);

    return `You are an AI Agent using the ReAct (Reason → Act → Observe) framework. Iteration ${iter}.

GOAL:
${ctx.goal}
${editorHint}

RUNTIME CAPABILITY CONTRACT:
${capabilityHint}${observations}

AGENT MODE TOOL REQUIREMENTS:
In Agent mode, you MUST use tools to inspect, create or edit, and verify files in the workspace. Use tools such as list_directory and file_read to inspect, file_write to create or edit, and terminal_exec or run_diagnostics to verify the result. Never dump file contents or code blocks in chat instead of calling file_write. Do not emit FINAL_ANSWER until all required actions have actually been executed and verified with tools.

Available tools: vector_search(query, topN), file_read(path), file_write(path, content), grep_search(pattern, glob), find_references(file, line, character), terminal_exec(command), web_fetch(url), run_diagnostics(file), git_status(), git_diff(staged), open_file(path, line), list_directory(path), mcp_call(serverId, toolName, args)

Respond in EXACTLY this format:

THOUGHT: <reasoning about what to do next, max 3 sentences>
ACTION: <tool_name>(<JSON args>)
OR
FINAL_ANSWER: <if goal is complete>

Example:
THOUGHT: I should search the workspace for documents about the leave policy.
ACTION: vector_search({"query": "leave policy", "topN": 6})`;
  }

  private captureChunkUsage(ctx: AgentContext, chunk: ChatStreamChunk): void {
    if (!chunk.usage) return;
    const tokensIn = chunk.usage.prompt_tokens ?? chunk.usage.input_tokens;
    const tokensOut = chunk.usage.completion_tokens ?? chunk.usage.output_tokens;
    if (typeof tokensIn === 'number' && Number.isFinite(tokensIn)) ctx.tokensIn += tokensIn;
    if (typeof tokensOut === 'number' && Number.isFinite(tokensOut)) ctx.tokensOut += tokensOut;
  }

  private async synthesizeFinalAnswer(ctx: AgentContext, onEvent: AgentEventHandler, _lastThought: string): Promise<void> {
    const observationContext = formatObservationContext(ctx.accumulatedObservations);
    const observationsBlock = observationContext
      ? `\n\n--- OBSERVATIONS FROM TOOL CALLS ---\n${observationContext}`
      : '';

    const editorBlock = ctx.editorContext
      ? `\n\n--- EDITOR CONTEXT (${ctx.editorContext.label}) ---\n\`\`\`${ctx.editorContext.language}\n${ctx.editorContext.content.slice(0, 4000)}\n\`\`\``
      : '';

    const prompt = `You are an AnythingLLM AI Agent. Based on the goal and the tool-call observations below, produce a comprehensive final answer in clear, structured English.

GOAL:
${ctx.goal}${editorBlock}${observationsBlock}

Report ONLY actions actually observed in the tool log. Claim a file was created or modified only when the log shows a successful file_write result. Claim tests passed only when terminal_exec ran the tests and its output shows success. Never claim files were created/modified or tests passed if file_write / terminal_exec were not executed.

Provide a structured, complete, and actionable answer. If information is insufficient, admit it honestly and suggest next steps.`;

    const step: AgentStep = {
      id: `final-synthesize`,
      tool: 'chat',
      title: 'Synthesize the final answer',
      status: 'running',
    };
    onEvent({ type: 'step_start', payload: { stepId: step.id, tool: 'chat' } });
    onEvent({ type: 'step_progress', payload: { stepId: step.id, message: 'Streaming final answer...' } });

    let totalChars = 0;
    await this.client.streamChat(
      ctx.workspaceSlug,
      { message: prompt, mode: Config.chatMode, threadSlug: ctx.threadSlug },
      (chunk: ChatStreamChunk) => {
        if (ctx.abortSignal?.aborted) return;
        this.captureChunkUsage(ctx, chunk);
        if (chunk.textResponse) {
          totalChars += chunk.textResponse.length;
          onEvent({ type: 'token', payload: { text: chunk.textResponse } });
        }
        if (chunk.reasoningResponse) {
          onEvent({ type: 'thinking', payload: { text: chunk.reasoningResponse } });
        }
        if (chunk.sources && chunk.sources.length > 0) {
          for (const s of chunk.sources) {
            ctx.accumulatedSources.push({
              title: s.title ?? s.source,
              source: s.source,
              text: s.text?.slice(0, 300),
            });
          }
          onEvent({
            type: 'sources',
            payload: {
              sources: ctx.accumulatedSources.map((s) => ({
                title: s.title ?? s.source,
                source: s.source,
                text: s.text?.slice(0, 300),
              })),
            },
          });
        }
        if (chunk.error) {
          onEvent({ type: 'error', payload: { message: chunk.error } });
        }
      },
      ctx.abortSignal
    );

    step.status = 'done';
    step.result = `Generated ${totalChars} chars`;
    onEvent({ type: 'step_done', payload: { stepId: step.id, tool: 'chat', result: step.result } });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Strategy 4: Native function calling
  // ─────────────────────────────────────────────────────────────────────────────

  private async runNativeFunctionCallingLoop(ctx: AgentContext, onEvent: AgentEventHandler): Promise<void> {
    const tools = toNativeToolDefinitions();
    let iteration = 0;
    const maxIter = 5;

    while (iteration < maxIter) {
      if (ctx.abortSignal?.aborted) return;
      iteration++;
      ctx.iteration = iteration;
      onEvent({ type: 'iteration', payload: { iteration, maxIterations: maxIter } });

      const observationContext = formatObservationContext(ctx.accumulatedObservations);
      const observationsBlock = observationContext
        ? `\n\n--- TOOL RESULTS SO FAR ---\n${observationContext}`
        : '';

      const prompt = `${ctx.goal}${observationsBlock}`;

      let assistantText = '';
      const toolCalls: NativeToolCall[] = [];
      let reasoning = '';

      const step: AgentStep = {
        id: `native-iter${iteration}`,
        tool: 'chat',
        title: `Native call iteration ${iteration}`,
        status: 'running',
        iteration,
      };
      onEvent({ type: 'step_start', payload: { stepId: step.id, tool: 'chat', iteration } });

      try {
        await this.client.streamChat(
          ctx.workspaceSlug,
          { message: prompt, mode: 'chat', tools, threadSlug: ctx.threadSlug },
          (chunk: ChatStreamChunk) => {
            if (ctx.abortSignal?.aborted) return;
            this.captureChunkUsage(ctx, chunk);
            if (chunk.textResponse) {
              assistantText += chunk.textResponse;
              onEvent({ type: 'token', payload: { text: chunk.textResponse } });
            }
            if (chunk.reasoningResponse) {
              reasoning += chunk.reasoningResponse;
              onEvent({ type: 'thinking', payload: { text: chunk.reasoningResponse } });
            }
            if (chunk.toolCalls && chunk.toolCalls.length > 0) {
              for (const tc of chunk.toolCalls) {
                toolCalls.push(tc);
                onEvent({ type: 'tool_call', payload: { tool: tc.function.name, args: tc.function.arguments, iteration } });
              }
            }
            if (chunk.sources && chunk.sources.length > 0) {
              for (const s of chunk.sources) {
                ctx.accumulatedSources.push({ title: s.title ?? s.source, source: s.source, text: s.text?.slice(0, 300) });
              }
              onEvent({ type: 'sources', payload: { sources: ctx.accumulatedSources.map((s) => ({ title: s.title ?? s.source, source: s.source, text: s.text?.slice(0, 300) })) } });
            }
          },
          ctx.abortSignal
        );
      } catch (err) {
        step.status = 'failed';
        const msg = err instanceof Error ? err.message : String(err);
        onEvent({ type: 'step_failed', payload: { stepId: step.id, tool: 'chat', error: msg } });
        if (ctx.abortSignal?.aborted || (err instanceof AnythingLLMError && err.status === 408)) throw err;
        // Fallback to ReAct
        Logger.warn('Native function calling failed, falling back to ReAct', err);
        await this.runReActLoop(ctx, onEvent, 3);
        return;
      }

      step.status = 'done';
      onEvent({ type: 'step_done', payload: { stepId: step.id, tool: 'chat', result: `${toolCalls.length} tool calls, ${assistantText.length} chars text, ${reasoning.length} chars reasoning` } });

      // No tool calls = model gave final answer
      if (toolCalls.length === 0) {
        return;
      }

      // Execute each tool call
      for (const tc of toolCalls) {
        if (ctx.abortSignal?.aborted) return;
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(tc.function.arguments || '{}');
        } catch {
          args = {};
        }

        const execStep: AgentStep = {
          id: `native-exec-${tc.id}`,
          tool: (tc.function.name as AgentToolName) ?? 'chat',
          title: `Execute ${tc.function.name}`,
          status: 'running',
          iteration,
        };
        onEvent({ type: 'step_start', payload: { stepId: execStep.id, tool: tc.function.name, iteration } });

        const result = await executeTool(tc.function.name, args, ctx.toolContext, (msg) => {
          onEvent({ type: 'step_progress', payload: { stepId: execStep.id, message: msg, iteration } });
        });

        execStep.status = result.ok ? 'done' : 'failed';
        execStep.result = result.output.slice(0, 500);
        onEvent({
          type: result.ok ? 'step_done' : 'step_failed',
          payload: { stepId: execStep.id, tool: tc.function.name, result: result.output.slice(0, 200), error: result.ok ? undefined : result.output, iteration },
        });

        if (result.sources) {
          for (const s of result.sources) ctx.accumulatedSources.push(s);
        }

        appendBoundedObservation(ctx.accumulatedObservations, `Tool ${tc.function.name} returned:\n${truncateObservation(result.output)}`);
      }
    }

    // Hit max iter — give whatever we have
    if (ctx.accumulatedObservations.length > 0) {
      await this.synthesizeFinalAnswer(ctx, onEvent, '');
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Step executor (for heuristic & llm strategies)
  // ─────────────────────────────────────────────────────────────────────────────

  private async executeStep(
    step: AgentStep,
    ctx: AgentContext,
    onEvent: AgentEventHandler
  ): Promise<void> {
    step.status = 'running';
    step.startedAt = Date.now();
    onEvent({ type: 'step_start', payload: { stepId: step.id, tool: step.tool } });

    try {
      switch (step.tool) {
        case 'read_editor':
          await this.toolReadEditor(step, ctx, onEvent);
          break;
        case 'vector_search':
          await this.toolVectorSearch(step, ctx, onEvent);
          break;
        case 'upload_current':
          await this.toolUploadCurrent(step, ctx, onEvent);
          break;
        case 'chat':
          await this.toolChat(step, ctx, onEvent);
          break;
        case 'finalize':
          break;
        default:
          // Delegate to new tool registry
          await this.toolFromRegistry(step, ctx, onEvent);
      }
      step.status = 'done';
      step.endedAt = Date.now();
      onEvent({
        type: 'step_done',
        payload: {
          stepId: step.id,
          tool: step.tool,
          result: step.result,
          durationMs: step.endedAt - (step.startedAt ?? 0),
        },
      });
    } catch (err) {
      step.status = 'failed';
      step.endedAt = Date.now();
      const msg = err instanceof Error ? err.message : String(err);
      step.result = `FAILED: ${msg}`;
      onEvent({
        type: 'step_failed',
        payload: { stepId: step.id, tool: step.tool, error: msg },
      });
      if (step.tool === 'chat') throw err;
    }
  }

  private async toolReadEditor(step: AgentStep, ctx: AgentContext, _onEvent: AgentEventHandler): Promise<void> {
    if (!ctx.editorContext) {
      step.result = 'No active editor.';
      return;
    }
    const truncated = ctx.editorContext.content.slice(0, 6000);
    appendBoundedObservation(
      ctx.accumulatedObservations,
      `--- Editor context: ${ctx.editorContext.label} (${ctx.editorContext.language}) ---\n\`\`\`${ctx.editorContext.language}\n${truncated}\n\`\`\``
    );
    step.result = `Loaded ${truncated.length} chars from ${ctx.editorContext.label}`;
  }

  private async toolVectorSearch(step: AgentStep, ctx: AgentContext, onEvent: AgentEventHandler): Promise<void> {
    const query = this.extractQuery(ctx.goal);
    onEvent({ type: 'step_progress', payload: { stepId: step.id, message: `Searching: "${query}"` } });

    const result = await executeTool('vector_search', { query, topN: 6 }, ctx.toolContext, (msg) => {
      onEvent({ type: 'step_progress', payload: { stepId: step.id, message: msg } });
    });

    step.result = result.output.slice(0, 500);
    if (result.sources) {
      for (const s of result.sources) ctx.accumulatedSources.push(s);
      onEvent({
        type: 'sources',
        payload: {
          sources: ctx.accumulatedSources.map((s) => ({
            title: s.title ?? s.source,
            source: s.source,
            text: s.text?.slice(0, 300),
          })),
        },
      });
    }
  }

  private async toolUploadCurrent(step: AgentStep, ctx: AgentContext, onEvent: AgentEventHandler): Promise<void> {
    if (!ctx.editorContext) {
      step.result = 'No file to upload.';
      return;
    }
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      step.result = 'Editor is not active.';
      return;
    }

    const fileName = editor.document.uri.fsPath.split('/').pop() ?? 'document.txt';
    onEvent({ type: 'step_progress', payload: { stepId: step.id, message: `Uploading ${fileName}...` } });

    const content = new Uint8Array(Buffer.from(editor.document.getText(), 'utf-8'));
    const result = await this.client.uploadFile(content, fileName, 'text/plain');

    if (result.success && result.documents.length > 0) {
      await this.client.updateEmbeddings(
        ctx.workspaceSlug,
        result.documents.map((d) => d.name)
      );
      step.result = `Uploaded & embedded: ${fileName}`;
    } else {
      step.result = `Upload failed: ${result.error ?? 'Unknown'}`;
    }
  }

  private async toolChat(step: AgentStep, ctx: AgentContext, onEvent: AgentEventHandler): Promise<void> {
    const observationContext = formatObservationContext(ctx.accumulatedObservations);
    const contextBlock = observationContext
      ? `\n\n--- Additional context accumulated so far ---\n${observationContext}`
      : '';

    const systemPrompt = `You are an AnythingLLM AI Agent. Accomplish the user's goal below by leveraging the context you gathered via tool calls. Reply in clear, structured English.`;
    const finalPrompt = `${systemPrompt}\n\nUSER GOAL:\n${ctx.goal}${contextBlock}`;

    onEvent({ type: 'step_progress', payload: { stepId: step.id, message: 'Streaming LLM response...' } });

    let totalChars = 0;
    await this.client.streamChat(
      ctx.workspaceSlug,
      { message: finalPrompt, mode: Config.chatMode, threadSlug: ctx.threadSlug },
      (chunk: ChatStreamChunk) => {
        if (ctx.abortSignal?.aborted) return;
        this.captureChunkUsage(ctx, chunk);
        if (chunk.textResponse) {
          totalChars += chunk.textResponse.length;
          onEvent({ type: 'token', payload: { text: chunk.textResponse } });
        }
        if (chunk.reasoningResponse) {
          onEvent({ type: 'thinking', payload: { text: chunk.reasoningResponse } });
        }
        if (chunk.sources && chunk.sources.length > 0) {
          for (const s of chunk.sources) {
            ctx.accumulatedSources.push({
              title: s.title ?? s.source,
              source: s.source,
              text: s.text?.slice(0, 300),
            });
          }
          onEvent({
            type: 'sources',
            payload: {
              sources: ctx.accumulatedSources.map((s) => ({
                title: s.title ?? s.source,
                source: s.source,
                text: s.text?.slice(0, 300),
              })),
            },
          });
        }
        if (chunk.error) {
          onEvent({ type: 'error', payload: { message: chunk.error } });
        }
      },
      ctx.abortSignal
    );

    step.result = `Generated ${totalChars} chars response.`;
  }

  private async toolFromRegistry(step: AgentStep, ctx: AgentContext, onEvent: AgentEventHandler): Promise<void> {
    const fallbackQuery = this.extractQuery(ctx.goal);
    const args = step.args && Object.keys(step.args).length > 0
      ? step.args
      : fallbackArgsForTool(step.tool, fallbackQuery);
    const result = await executeTool(
      step.tool,
      args,
      ctx.toolContext,
      (msg) => onEvent({ type: 'step_progress', payload: { stepId: step.id, message: msg } })
    );

    step.result = result.output.slice(0, 500);
    appendBoundedObservation(ctx.accumulatedObservations, `[${step.tool}] ${truncateObservation(result.output)}`);

    if (result.sources) {
      for (const s of result.sources) ctx.accumulatedSources.push(s);
      onEvent({
        type: 'sources',
        payload: {
          sources: ctx.accumulatedSources.map((s) => ({
            title: s.title ?? s.source,
            source: s.source,
            text: s.text?.slice(0, 300),
          })),
        },
      });
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Helpers
  // ─────────────────────────────────────────────────────────────────────────────

  private getDefaultStrategy(): 'heuristic' | 'llm' | 'react' | 'native' {
    return Config.section.get<'heuristic' | 'llm' | 'react' | 'native'>('agentPlanner', 'react');
  }

  private getDefaultMaxIterations(): number {
    return Config.section.get<number>('agentMaxIterations', MAX_ITERATIONS_DEFAULT);
  }

  private extractQuery(goal: string): string {
    return goal
      .replace(/^(search|find|look up|show)\s+(documents?|docs?)?\s*(about|for|related to)?\s*/i, '')
      .trim()
      .slice(0, 120) || goal;
  }

  private stepToPublic(s: AgentStep) {
    return {
      id: s.id,
      tool: s.tool,
      title: s.title,
      detail: s.detail,
      status: s.status,
      iteration: s.iteration,
      reasoning: s.reasoning,
    };
  }

  private getActiveEditorContext(): { label: string; content: string; language: string } | undefined {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return undefined;
    const selection = editor.selection;
    const doc = editor.document;
    const fileName = doc.uri.fsPath.split('/').pop() ?? 'untitled';
    const content = selection && !selection.isEmpty ? doc.getText(selection) : doc.getText();
    if (!content.trim()) return undefined;
    const label = selection && !selection.isEmpty ? `selection in ${fileName}` : fileName;
    return { label, content, language: doc.languageId };
  }
}

/**
 * Check whether an error originated from the AnythingLLM API.
 */
export function isAnythingLLMError(err: unknown): err is AnythingLLMError {
  return err instanceof AnythingLLMError;
}
