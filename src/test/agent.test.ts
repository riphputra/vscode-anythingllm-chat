import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { suite, suiteSetup, suiteTeardown, test } from 'mocha';
import { AnythingLLMClient, AnythingLLMError } from '../anythingllmClient';
import { Logger } from '../logger';
import {
  Agent,
  appendBoundedObservation,
  decodeReActArguments,
  extractReActContent,
  formatObservationContext,
  getCommandPrefixGuard,
  hasEmptyTerminalStdout,
  normalizeMaxIterations,
  normalizeTerminalCommandKey,
  normalizeTerminalVariantKey,
  parseReActAction,
  ReActFailureGuards,
  truncateObservation,
} from '../agent';
import { ChatPanelProvider } from '../chatPanel';
import { executeTool } from '../agentTools';
import { HistoryStore } from '../historyStore';
import { StateManager } from '../state';
import type { ToolContext } from '../agentTools';

function createStreamingClient(responses: string[], prompts: string[] = []): AnythingLLMClient {
  let responseIndex = 0;
  return {
    async streamChat(
      _workspaceSlug: string,
      options: { message: string },
      onChunk: (chunk: { id: string; type: string; textResponse: string; close: boolean }) => void
    ) {
      prompts.push(options.message);
      onChunk({
        id: 'test',
        type: 'textResponse',
        textResponse: responses[responseIndex++] ?? '',
        close: true,
      });
    },
  } as unknown as AnythingLLMClient;
}

async function withAutomaticallyAllowedTool<T>(callback: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(vscode.window, 'showQuickPick');
  Object.defineProperty(vscode.window, 'showQuickPick', {
    configurable: true,
    writable: true,
    value: async () => ({ label: 'Always allow', decision: 'always_allow' }),
  });

  try {
    return await callback();
  } finally {
    if (descriptor) {
      Object.defineProperty(vscode.window, 'showQuickPick', descriptor);
    } else {
      Reflect.deleteProperty(vscode.window, 'showQuickPick');
    }
  }
}

function createTerminalToolContext(): ToolContext {
  return {
    workspaceSlug: 'workspace',
    client: createStreamingClient([]),
    shell: process.env.ComSpec,
  };
}

function createHistoryStore(): HistoryStore {
  const values = new Map<string, unknown>();
  const context = {
    globalState: {
      get: <T>(key: string, defaultValue?: T): T | undefined =>
        values.has(key) ? values.get(key) as T : defaultValue,
      update: async (key: string, value: unknown) => {
        values.set(key, value);
      },
    },
  } as unknown as vscode.ExtensionContext;
  return new HistoryStore(context);
}

type ChatPanelHarness = ChatPanelProvider & {
  testOutbound: Array<{ type: string; payload?: unknown }>;
};

function createPanelHarness(client: AnythingLLMClient, historyStore = createHistoryStore()): ChatPanelHarness {
  const panel = Object.create(ChatPanelProvider.prototype) as ChatPanelHarness;
  const outbound: Array<{ type: string; payload?: unknown }> = [];
  Object.defineProperties(panel, {
    client: { value: client },
    historyStore: { value: historyStore },
    panel: { value: { webview: { postMessage: (message: { type: string; payload?: unknown }) => {
      outbound.push(message);
    } } } },
    testOutbound: { value: outbound },
  });
  return panel;
}

suite('Agent ReAct parsing and observations', () => {
  let sysAuditWorkspacePath = '';
  let workspaceFoldersDescriptor: PropertyDescriptor | undefined;
  let initialWorkspaceSlug = '';
  let initialThreadSlug = 'default';

  suiteSetup(async () => {
    sysAuditWorkspacePath = await fs.mkdtemp(path.join(os.tmpdir(), 'anythingllm-agent-test-'));
    await fs.mkdir(path.join(sysAuditWorkspacePath, 'SysAudit'));
    workspaceFoldersDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders');
    initialWorkspaceSlug = StateManager.instance.activeWorkspaceSlug;
    initialThreadSlug = StateManager.instance.activeThreadSlug;
    Object.defineProperty(vscode.workspace, 'workspaceFolders', {
      configurable: true,
      value: [{
        uri: vscode.Uri.file(sysAuditWorkspacePath),
        name: path.basename(sysAuditWorkspacePath),
        index: 0,
      }],
    });
  });

  suiteTeardown(async () => {
    if (workspaceFoldersDescriptor) {
      Object.defineProperty(vscode.workspace, 'workspaceFolders', workspaceFoldersDescriptor);
    } else {
      Reflect.deleteProperty(vscode.workspace, 'workspaceFolders');
    }
    if (sysAuditWorkspacePath) {
      await fs.rm(sysAuditWorkspacePath, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
    StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
    if (initialWorkspaceSlug) {
      StateManager.instance.setActiveThread(initialWorkspaceSlug, initialThreadSlug);
    }
  });

  test('parses command code containing shell substitutions and parentheses', () => {
    const args = JSON.stringify({ command: 'Write-Output $(Get-Date)' });
    const action = parseReActAction(`ACTION: terminal_exec(${args})`);

    assert.deepStrictEqual(action, { toolName: 'terminal_exec', argsStr: args });
    assert.deepStrictEqual(decodeReActArguments('terminal_exec', action?.argsStr, ''), {
      ok: true,
      args: { command: 'Write-Output $(Get-Date)' },
    });
  });

  test('parses escaped nested quotes and balanced nested JSON', () => {
    const args = JSON.stringify({
      serverId: 'local',
      toolName: 'inspect',
      args: { command: 'Write-Output "inside (quotes)" $(Get-Date)' },
    });
    const action = parseReActAction(`THOUGHT: inspect nested args\nACTION: mcp_call(${args})`);

    assert.deepStrictEqual(action, { toolName: 'mcp_call', argsStr: args });
  });

  test('decodes file_write objects and one JSON-stringified object layer', () => {
    const fileArgs = { path: 'output.txt', content: 'contents' };
    const encoded = JSON.stringify(fileArgs);

    assert.deepStrictEqual(decodeReActArguments('file_write', encoded, ''), {
      ok: true,
      args: fileArgs,
    });
    assert.deepStrictEqual(decodeReActArguments('file_write', JSON.stringify(encoded), ''), {
      ok: true,
      args: fileArgs,
    });
  });

  test('explains escaping for invalid terminal_exec JSON, including stringified arguments', () => {
    const invalid = '{"command":"C:\\bad\\path"}';
    let parseError = '';
    try {
      JSON.parse(invalid);
    } catch (error) {
      if (error instanceof Error) parseError = error.message.slice(0, 180);
    }
    assert.ok(parseError);
    for (const input of [invalid, JSON.stringify(invalid)]) {
      const result = decodeReActArguments('terminal_exec', input, '');
      assert.strictEqual(result.ok, false);
      if (!result.ok) {
        assert.match(result.error, /Invalid JSON(?:-stringified)? arguments for terminal_exec/);
        assert.ok(result.error.includes('backslashes as \\\\'));
        assert.ok(result.error.includes('inner double quotes as \\"'));
        assert.match(result.error, /or use \/ for Windows paths/);
        assert.ok(result.error.includes(parseError));
      }
    }
  });

  test('a valid tool call resets the malformed-argument streak', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const invalid = 'THOUGHT: Inspect.\nACTION: list_directory({"path":})';
    const valid = 'THOUGHT: Inspect the workspace.\nACTION: list_directory({})';
    const client = createStreamingClient([
      invalid, invalid, valid, invalid, invalid, 'FINAL_ANSWER: Inspection attempted.', 'Inspection attempted.',
    ], prompts);

    await new Agent(client).run('workspace', 'Inspect the workspace', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 20,
    });

    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 6);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
    assert.notStrictEqual(
      (events.find((event) => event.type === 'done')?.payload as { reason?: string }).reason,
      'loop_detected'
    );
  });

  test('stops after three consecutive malformed tool calls with partial progress', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const malformed = 'THOUGHT: Run the command.\nACTION: terminal_exec({"command":"C:\\bad\\path"})';
    const client = createStreamingClient([
      malformed, malformed, malformed, 'Stopped with partial progress.',
    ], prompts);

    await new Agent(client).run('workspace', 'Run the command', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 20,
    });

    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 3);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 0);
    assert.strictEqual(events.filter((event) => event.type === 'tool_result').length, 3);
    assert.match(prompts[1], /Escape backslashes/);
    assert.match(prompts[3], /partial-progress result/i);
    assert.strictEqual(
      (events.find((event) => event.type === 'done')?.payload as { reason?: string }).reason,
      'loop_detected'
    );
  });

  test('rejects malformed file_write JSON without emitting a tool call', async () => {
    const responses = [
      'THOUGHT: write the file\nACTION: file_write({"path":"output.txt","content":})',
      'THOUGHT: The invalid action was rejected. FINAL_ANSWER: done',
      'Completed.',
    ];
    let responseIndex = 0;
    const client = {
      async streamChat(
        _workspaceSlug: string,
        _options: unknown,
        onChunk: (chunk: { id: string; type: string; textResponse: string; close: boolean }) => void
      ) {
        onChunk({
          id: 'test',
          type: 'textResponse',
          textResponse: responses[responseIndex++] ?? '',
          close: true,
        });
      },
    } as unknown as AnythingLLMClient;
    const events: Array<{ type: string; payload?: unknown }> = [];
    const agent = new Agent(client);

    await agent.run('workspace', 'Write output.txt', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 3,
    });

    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 0);
    assert.ok(events.some((event) =>
      event.type === 'step_failed' &&
      typeof (event.payload as { error?: unknown })?.error === 'string' &&
      (event.payload as { error: string }).error.includes('Invalid JSON arguments for file_write')
    ));
  });

  test('retries raw prose and code dumps with a corrective observation before executing a tool', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const client = createStreamingClient([
      'THOUGHT: Here is the implementation:\n```ts\nconst value = 1;\n```',
      'THOUGHT: Inspect the workspace first.\nACTION: git_status({})',
      'FINAL_ANSWER: The workspace was inspected.',
      'Inspection complete.',
    ], prompts);

    await new Agent(client).run('workspace', 'Inspect and update the workspace', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 5,
    });

    assert.match(prompts[0], /In Agent mode, you MUST use tools/);
    assert.match(prompts[0], /Never dump file contents or code blocks.*file_write/);
    assert.match(prompts[1], /No tool was executed/);
    assert.match(prompts[1], /Respond ONLY with THOUGHT: and a single ACTION:/);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 3);
  });

  test('retries premature final answers containing code or file-change claims', async () => {
    const prematureAnswers = [
      'FINAL_ANSWER: Created the file:\n```ts\nexport const value = 1;\n```',
      'FINAL_ANSWER: Created src/output.ts and verified it.',
    ];

    for (const prematureAnswer of prematureAnswers) {
      const prompts: string[] = [];
      const events: Array<{ type: string; payload?: unknown }> = [];
      const client = createStreamingClient([
        prematureAnswer,
        'THOUGHT: Check the workspace.\nACTION: git_status({})',
        'FINAL_ANSWER: The workspace was checked.',
        'Check complete.',
      ], prompts);

      await new Agent(client).run('workspace', 'Create and verify a file', (event) => events.push(event), undefined, {
        strategy: 'react',
        maxIterations: 5,
      });

      assert.match(prompts[1], /No tool was executed/);
      assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
      assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 3);
    }
  });

  test('resolves absolute workspace paths and rejects outside and symbolic-link paths', async () => {
    const file = path.join(sysAuditWorkspacePath, 'SysAudit', 'absolute-path-test.txt');
    await fs.writeFile(file, 'inside workspace', 'utf8');
    const mixedCase = (value: string) => process.platform === 'win32'
      ? value.replace(/^[a-z]/i, (letter) => letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase())
      : value;
    const context = createTerminalToolContext();

    const listing = await executeTool('list_directory', { path: mixedCase(sysAuditWorkspacePath) }, context);
    assert.strictEqual(listing.ok, true, listing.output);
    assert.match(listing.output, /SysAudit/);
    const read = await executeTool('file_read', { path: mixedCase(file) }, context);
    assert.strictEqual(read.ok, true, read.output);
    assert.match(read.output, /inside workspace/);

    await withAutomaticallyAllowedTool(async () => {
      const writtenFile = path.join(sysAuditWorkspacePath, 'SysAudit', 'absolute-write-test.txt');
      const written = await executeTool('file_write', { path: mixedCase(writtenFile), content: 'absolute write' }, context);
      assert.strictEqual(written.ok, true, written.output);
      assert.strictEqual(await fs.readFile(writtenFile, 'utf8'), 'absolute write');
    });

    for (const outside of [path.dirname(sysAuditWorkspacePath), `${sysAuditWorkspacePath}-sibling`, '..']) {
      for (const tool of ['list_directory', 'file_read']) {
        const result = await executeTool(tool, { path: outside }, context);
        assert.strictEqual(result.ok, false, `${tool}: ${outside}`);
        assert.match(result.output, /outside the workspace/i);
      }
    }
    const write = await executeTool('file_write', { path: path.join('..', 'outside.txt'), content: 'not written' }, context);
    assert.strictEqual(write.ok, false);
    assert.match(write.output, /outside the workspace/i);

    const link = path.join(sysAuditWorkspacePath, 'outside-link');
    await fs.symlink(os.tmpdir(), link, process.platform === 'win32' ? 'junction' : 'dir');
    const linked = await executeTool('list_directory', { path: link }, context);
    assert.strictEqual(linked.ok, false);
    assert.match(linked.output, /symbolic links/i);
  });

  test('skips repeated successful list_directory calls with a corrective observation', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const firstCall = 'THOUGHT: Inspect the target.\nACTION: list_directory({"path":"SysAudit","recursive":false})';
    const reorderedRepeat = 'THOUGHT: Inspect the target again.\nACTION: list_directory({"recursive":false,"path":"SysAudit"})';
    const client = createStreamingClient([
      firstCall,
      reorderedRepeat,
      'FINAL_ANSWER: The directory was inspected.',
      'The directory was inspected.',
    ], prompts);

    await new Agent(client).run('workspace', 'Inspect SysAudit', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 8,
    });

    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
    assert.match(prompts[2], /Repeated read-only call skipped/);
    assert.match(prompts[2], /iteration 1.*result is unchanged/i);
    assert.match(prompts[2], /file_read, file_write, or terminal_exec/);
  });

  test('clears repeated-read cache after terminal_exec executes', async () => {
    await withAutomaticallyAllowedTool(async () => {
      const prompts: string[] = [];
      const events: Array<{ type: string; payload?: unknown }> = [];
      const listCall = 'THOUGHT: Inspect the target.\nACTION: list_directory({"path":"SysAudit"})';
      const client = createStreamingClient([
        listCall,
        'THOUGHT: Check the environment.\nACTION: terminal_exec({"command":"echo repeat-guard-test"})',
        listCall,
        'FINAL_ANSWER: The directory was inspected around the command.',
        'The directory was inspected around the command.',
      ], prompts);

      await new Agent(client).run('workspace', 'Inspect SysAudit and verify', (event) => events.push(event), undefined, {
        strategy: 'react',
        maxIterations: 8,
      });

      const toolCalls = events
        .filter((event) => event.type === 'tool_call')
        .map((event) => (event.payload as { tool: string }).tool);
      assert.deepStrictEqual(toolCalls, ['list_directory', 'terminal_exec', 'list_directory']);
      assert.doesNotMatch(prompts[2], /Repeated read-only call skipped/);
    });
  });

  test('lists threads from array or object workspace details and falls back only when empty or missing', async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ path: string; method: string }> = [];
    const replies = [
      { workspace: [{ threads: [
        { slug: ' Named ', name: 'Display Name', createdAt: 'created', lastUpdatedAt: 'updated', workspaceId: 7 },
        { slug: ' Empty ', name: '', createdAt: 'empty-created' },
        { slug: ' Null ', name: null },
        { slug: ' Whitespace ', name: '   ' },
      ] }] },
      { workspace: { threads: [{ slug: ' Object ', name: 'Object Thread', createdAt: 'object-created' }] } },
      { workspace: { slug: 'space test' } },
      { history: [
        { threadSlug: ' Legacy ', prompt: 'Old conversation', createdAt: 'legacy-created' },
        { threadSlug: 'Legacy', prompt: 'Duplicate', createdAt: 'later' },
      ] },
      { workspace: [{ threads: [] }] },
      { history: [] },
    ];
    globalThis.fetch = async (input, init) => {
      requests.push({ path: new URL(String(input)).pathname, method: init?.method ?? 'GET' });
      const reply = replies.shift();
      if (!reply) throw new Error('Unexpected request');
      return new Response(JSON.stringify(reply), { status: 200 });
    };
    try {
      const client = new AnythingLLMClient(async () => 'test-key');
      const workspaceSlug = 'space test';
      assert.deepStrictEqual(await client.listThreads(workspaceSlug), [
        { slug: 'Named', name: 'Display Name', createdAt: 'created', lastUpdatedAt: 'updated', workspaceId: 7 },
        { slug: 'Empty', name: 'Empty', createdAt: 'empty-created', lastUpdatedAt: undefined, workspaceId: undefined },
        { slug: 'Null', name: 'Null', createdAt: '', lastUpdatedAt: undefined, workspaceId: undefined },
        { slug: 'Whitespace', name: 'Whitespace', createdAt: '', lastUpdatedAt: undefined, workspaceId: undefined },
      ]);
      assert.deepStrictEqual(await client.listThreads(workspaceSlug), [
        { slug: 'Object', name: 'Object Thread', createdAt: 'object-created', lastUpdatedAt: undefined, workspaceId: undefined },
      ]);
      assert.deepStrictEqual(await client.listThreads(workspaceSlug), [
        { slug: 'Legacy', name: 'Old conversation', createdAt: 'legacy-created' },
      ]);
      assert.deepStrictEqual(await client.listThreads(workspaceSlug), []);
      assert.deepStrictEqual(requests, [
        { path: '/api/v1/workspace/space%20test', method: 'GET' },
        { path: '/api/v1/workspace/space%20test', method: 'GET' },
        { path: '/api/v1/workspace/space%20test', method: 'GET' },
        { path: '/api/v1/workspace/space%20test/chats', method: 'GET' },
        { path: '/api/v1/workspace/space%20test', method: 'GET' },
        { path: '/api/v1/workspace/space%20test/chats', method: 'GET' },
      ]);
      assert.strictEqual(replies.length, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('does not fall back when workspace thread lookup fails or has an invalid shape', async () => {
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    let response = new Response(JSON.stringify({ error: 'Access denied' }), { status: 403 });
    globalThis.fetch = async (input) => {
      requests.push(new URL(String(input)).pathname);
      return response;
    };
    try {
      const client = new AnythingLLMClient(async () => 'test-key');
      await assert.rejects(client.listThreads('denied'), (err: unknown) =>
        err instanceof AnythingLLMError && err.status === 403
      );
      response = new Response(JSON.stringify({ workspace: { threads: 'invalid' } }), { status: 200 });
      await assert.rejects(client.listThreads('denied'), /invalid thread list/i);
      assert.deepStrictEqual(requests, ['/api/v1/workspace/denied', '/api/v1/workspace/denied']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('creates and activates a thread that is sent with chat requests', async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const historyStore = createHistoryStore();
    const workspaceSlug = 'thread-sync-test';
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.endsWith('/thread/new')) {
        return new Response(JSON.stringify({
          slug: ' Created-Thread ',
          name: 'Created Thread',
          createdAt: '',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/workspace/thread-sync-test')) {
        return new Response(JSON.stringify({
          workspace: [{ threads: [{ slug: 'Created-Thread', name: 'Created Thread', createdAt: '' }] }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/chats')) {
        return new Response(JSON.stringify({ history: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/stream-chat')) return new Response('', { status: 200 });
      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    try {
      const client = new AnythingLLMClient(async () => 'test-key');
      const panel = createPanelHarness(client, historyStore);
      await panel.createAndActivateThread(workspaceSlug, 'Created Thread');

      const createRequest = requests.find((request) => request.url.endsWith('/thread/new'));
      assert.ok(createRequest);
      assert.strictEqual(createRequest.method, 'POST');
      assert.strictEqual(
        new URL(createRequest.url).pathname,
        '/api/v1/workspace/thread-sync-test/thread/new'
      );
      assert.deepStrictEqual(JSON.parse(createRequest.body ?? '{}'), { name: 'Created Thread' });
      const listRequest = requests.find((request) => request.url.endsWith('/workspace/thread-sync-test'));
      assert.ok(listRequest);
      assert.strictEqual(listRequest.method, 'GET');
      assert.ok(!requests.some((request) => request.url.endsWith('/threads')));
      assert.ok(panel.testOutbound.some((message) =>
        message.type === 'threadsList' &&
        JSON.stringify(message.payload).includes('Created-Thread')
      ));

      assert.strictEqual(StateManager.instance.getActiveThreadSlug(workspaceSlug), 'Created-Thread');
      assert.ok(panel.testOutbound.some((message) =>
        message.type === 'activeThread' &&
        (message.payload as { threadSlug?: string }).threadSlug === 'Created-Thread'
      ));
      const threadCreatedNotice = panel.testOutbound.find((message) => message.type === 'threadCreated');
      assert.ok(threadCreatedNotice);
      assert.doesNotMatch(
        JSON.stringify(threadCreatedNotice),
        /\b(baru dibuat|dibuat|dihapus|dibersihkan|mengupload|menunggu)\b/i
      );

      await client.streamChat(
        workspaceSlug,
        { message: 'Use the created thread.', threadSlug: StateManager.instance.getActiveThreadSlug(workspaceSlug) },
        () => undefined
      );
      const streamRequest = requests.find((request) => request.url.endsWith('/stream-chat'));
      assert.ok(streamRequest);
      assert.strictEqual(
        new URL(streamRequest.url).pathname,
        '/api/v1/workspace/thread-sync-test/thread/Created-Thread/stream-chat'
      );

      const panelWithAsk = panel as unknown as {
        handleSendMessage(payload: {
          message: string;
          command: string;
          workspaceSlug: string;
          threadSlug?: string;
          agentMode: boolean;
        }): Promise<void>;
      };
      await panelWithAsk.handleSendMessage({
        message: 'Ask through /ask.',
        command: 'ask',
        workspaceSlug,
        threadSlug: 'default',
        agentMode: false,
      });
      const askRequest = requests.filter((request) => request.url.endsWith('/stream-chat')).at(-1);
      assert.ok(askRequest);
      assert.strictEqual(
        new URL(askRequest.url).pathname,
        '/api/v1/workspace/thread-sync-test/thread/Created-Thread/stream-chat'
      );
      assert.strictEqual(JSON.parse(askRequest.body ?? '{}').threadSlug, undefined);

      await historyStore.addMessage(workspaceSlug, {
        id: 'default-history',
        role: 'user',
        content: 'Default conversation',
        timestamp: Date.now(),
      }, 'default');
      await historyStore.addMessage(workspaceSlug, {
        id: 'thread-history',
        role: 'user',
        content: 'Thread conversation',
        timestamp: Date.now(),
      }, 'Created-Thread');
      assert.deepStrictEqual(
        (await historyStore.getSession(workspaceSlug, 'default'))?.messages.map((message) => message.id),
        ['default-history']
      );
      const createdThreadIds = (await historyStore.getSession(workspaceSlug, 'Created-Thread'))?.messages
        .map((message) => message.id) ?? [];
      assert.ok(createdThreadIds.includes('thread-history'));
    } finally {
      globalThis.fetch = originalFetch;
      StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
      StateManager.instance.setActiveThread(workspaceSlug, 'default');
    }
  });

  test('clearChat resets the host-selected new thread and excludes retained pins from later context', async () => {
    const originalFetch = globalThis.fetch;
    const originalInfo = Logger.info;
    const warningDescriptor = Object.getOwnPropertyDescriptor(vscode.window, 'showWarningMessage');
    const logs: string[] = [];
    Logger.info = (message) => logs.push(message);
    Object.defineProperty(vscode.window, 'showWarningMessage', {
      configurable: true,
      value: async () => 'Clear',
    });
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const workspaceSlug = 'clear-created-thread';
    const threadSlug = 'new-thread';
    const historyStore = createHistoryStore();
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      requests.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.endsWith('/thread/new')) {
        return new Response(JSON.stringify({ thread: { slug: threadSlug, name: 'New Thread' } }), { status: 200 });
      }
      if (url.endsWith('/workspace/clear-created-thread')) {
        return new Response(JSON.stringify({ workspace: { threads: [{ slug: threadSlug, name: 'New Thread' }] } }), { status: 200 });
      }
      if (url.endsWith('/stream-chat')) return new Response('', { status: 200 });
      if (url.endsWith('/chat')) {
        return new Response(JSON.stringify({
          type: 'textResponse', textResponse: 'Chat history was reset!', error: null,
        }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    try {
      const panel = createPanelHarness(new AnythingLLMClient(async () => 'test-key'), historyStore);
      await panel.createAndActivateThread(workspaceSlug, 'New Thread');
      await historyStore.addMessage(workspaceSlug, {
        id: 'secret-pin', role: 'user', content: 'Secret: avocado', pinned: true, timestamp: Date.now(),
      }, threadSlug);
      await historyStore.addMessage(workspaceSlug, {
        id: 'secret-unpinned', role: 'assistant', content: 'avocado', timestamp: Date.now(),
      }, threadSlug);
      await historyStore.addMessage(workspaceSlug, {
        id: 'other-thread', role: 'user', content: 'Keep other thread', timestamp: Date.now(),
      }, 'default');

      const dispatcher = panel as unknown as {
        handleMessage(message: { type: string; payload?: { threadSlug?: string } }): Promise<void>;
        handleSendMessage(payload: {
          message: string; command: string; workspaceSlug: string; threadSlug?: string; agentMode: boolean;
        }): Promise<void>;
      };
      await dispatcher.handleMessage({ type: 'clearChat', payload: { threadSlug: 'default' } });
      await dispatcher.handleMessage({ type: 'clearChat' });
      const resets = requests.filter((request) => request.url.endsWith('/chat'));
      assert.strictEqual(resets.length, 2);
      for (const reset of resets) {
        assert.strictEqual(reset.method, 'POST');
        assert.strictEqual(new URL(reset.url).pathname, '/api/v1/workspace/clear-created-thread/thread/new-thread/chat');
        assert.deepStrictEqual(JSON.parse(reset.body ?? '{}'), { message: '', mode: 'chat', reset: true });
        assert.ok(logs.some((message) => message.includes(reset.url) &&
          message.includes('threadSlug="new-thread"') && message.includes('"textResponse":"Chat history was reset!"') &&
          message.includes('"type":"textResponse"') && message.includes('"error":null')));
      }
      assert.deepStrictEqual((await historyStore.getSession(workspaceSlug, threadSlug))?.messages.map((m) => m.id), ['secret-pin']);
      assert.deepStrictEqual(await historyStore.getMultiTurnContext(workspaceSlug, 10, threadSlug), []);
      assert.deepStrictEqual((await historyStore.getMultiTurnContext(workspaceSlug, 10, 'default')).map((m) => m.id), ['other-thread']);
      assert.strictEqual(StateManager.instance.getActiveThreadSlug(workspaceSlug), threadSlug);

      await dispatcher.handleSendMessage({
        message: 'Question after clear', command: 'ask', workspaceSlug, threadSlug: 'default', agentMode: false,
      });
      const ask = requests.find((request) => request.url.endsWith('/stream-chat'));
      assert.ok(ask);
      assert.strictEqual(new URL(ask.url).pathname, '/api/v1/workspace/clear-created-thread/thread/new-thread/stream-chat');
      const body = JSON.parse(ask.body ?? '{}') as { history?: Array<{ content: string }> };
      assert.ok(body.history?.some((message) => message.content === 'Question after clear'));
      assert.ok(body.history?.every((message) => !message.content.includes('avocado')));
    } finally {
      globalThis.fetch = originalFetch;
      Logger.info = originalInfo;
      if (warningDescriptor) {
        Object.defineProperty(vscode.window, 'showWarningMessage', warningDescriptor);
      } else {
        Reflect.deleteProperty(vscode.window, 'showWarningMessage');
      }
      StateManager.instance.setActiveThread(workspaceSlug, 'default');
      StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
      if (initialWorkspaceSlug) StateManager.instance.setActiveThread(initialWorkspaceSlug, initialThreadSlug);
    }
  });

  test('resets the active thread context and preserves local history on API errors', async () => {
    const originalFetch = globalThis.fetch;
    const originalLoggerError = Logger.error;
    const originalLoggerInfo = Logger.info;
    const logs: string[] = [];
    const infoLogs: string[] = [];
    Logger.error = (message) => logs.push(message);
    Logger.info = (message) => infoLogs.push(message);
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const workspaceSlug = 'thread-clear-test';
    const threadSlug = 'existing-thread';
    const historyStore = createHistoryStore();
    await historyStore.addMessage(workspaceSlug, {
      id: 'keep-on-error',
      role: 'user',
      content: 'Keep this if the server rejects clear.',
      timestamp: Date.now(),
    }, threadSlug);
    StateManager.instance.setActiveWorkspace(workspaceSlug);
    StateManager.instance.setActiveThread(workspaceSlug, threadSlug);
    let status = 400;
    let payload: object = { error: 'Thread reset rejected.' };
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
      return new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    try {
      const client = new AnythingLLMClient(async () => 'test-key');
      const panel = createPanelHarness(client, historyStore);
      assert.strictEqual(await panel.clearActiveThread(), false);
      assert.strictEqual(requests[0].method, 'POST');
      assert.strictEqual(
        new URL(requests[0].url).pathname,
        '/api/v1/workspace/thread-clear-test/thread/existing-thread/chat'
      );
      assert.deepStrictEqual(JSON.parse(requests[0].body ?? '{}'), { message: '', mode: 'chat', reset: true });
      assert.ok(logs.some((message) => message.includes('HTTP 400') && message.includes(requests[0].url)));
      assert.ok(infoLogs.some((message) => message.includes('HTTP 400') &&
        message.includes(requests[0].url) && message.includes('threadSlug="existing-thread"')));
      assert.ok(panel.testOutbound.some((message) =>
        message.type === 'chatError' &&
        (message.payload as { message?: string }).message?.includes('HTTP 400')
      ));
      assert.deepStrictEqual(
        (await historyStore.getSession(workspaceSlug, threadSlug))?.messages.map((message) => message.id),
        ['keep-on-error']
      );
      assert.ok(panel.testOutbound.some((message) => message.type === 'chatError'));
      assert.ok(!panel.testOutbound.some((message) => message.type === 'chatCleared'));

      status = 200;
      assert.strictEqual(await panel.clearActiveThread(), false);
      assert.ok(logs.some((message) => message.includes('HTTP 200') && message.includes(requests[1].url)));
      assert.ok(panel.testOutbound.some((message) =>
        message.type === 'chatError' &&
        (message.payload as { message?: string }).message?.includes('Thread reset rejected.')
      ));
      assert.deepStrictEqual(
        (await historyStore.getSession(workspaceSlug, threadSlug))?.messages.map((message) => message.id),
        ['keep-on-error']
      );
      assert.ok(!panel.testOutbound.some((message) => message.type === 'chatCleared'));

      payload = { type: 'abort', error: null, textResponse: null };
      assert.strictEqual(await panel.clearActiveThread(), false);
      assert.ok(panel.testOutbound.some((message) =>
        message.type === 'chatError' &&
        (message.payload as { message?: string }).message?.includes('aborted')
      ));
      assert.ok(infoLogs.some((message) => message.includes('"type":"abort"') &&
        message.includes(requests[2].url) && message.includes('threadSlug="existing-thread"')));
      assert.deepStrictEqual(
        (await historyStore.getSession(workspaceSlug, threadSlug))?.messages.map((message) => message.id),
        ['keep-on-error']
      );
      assert.ok(!panel.testOutbound.some((message) => message.type === 'chatCleared'));

      payload = { error: null, textResponse: 'Chat history was reset!' };
      await historyStore.addMessage(workspaceSlug, {
        id: 'default-history-remains',
        role: 'user',
        content: 'Default thread history.',
        timestamp: Date.now(),
      }, 'default');
      assert.strictEqual(await panel.clearActiveThread(), true);
      assert.deepStrictEqual(
        (await historyStore.getSession(workspaceSlug, threadSlug))?.messages,
        []
      );
      assert.deepStrictEqual(
        (await historyStore.getSession(workspaceSlug, 'default'))?.messages.map((message) => message.id),
        ['default-history-remains']
      );
      const notice = panel.testOutbound.find((message) => message.type === 'chatCleared');
      assert.ok(notice);
      const noticePayload = notice.payload as { workspaceSlug: string; threadSlug: string; message: string };
      assert.strictEqual(noticePayload.workspaceSlug, workspaceSlug);
      assert.strictEqual(noticePayload.threadSlug, threadSlug);
      assert.match(noticePayload.message, /local chat was cleared.*server-side LLM context was reset/i);
      assert.match(noticePayload.message, /prior messages remain visible in the AnythingLLM web UI/i);

      StateManager.instance.setActiveThread(workspaceSlug, 'default');
      assert.strictEqual(await panel.clearActiveThread(), true);
      assert.strictEqual(StateManager.instance.getActiveThreadSlug(workspaceSlug), 'default');
      assert.strictEqual(requests[4].method, 'POST');
      assert.strictEqual(new URL(requests[4].url).pathname, '/api/v1/workspace/thread-clear-test/chat');
      assert.deepStrictEqual(JSON.parse(requests[4].body ?? '{}'), { message: '', mode: 'chat', reset: true });
      assert.deepStrictEqual((await historyStore.getSession(workspaceSlug, 'default'))?.messages, []);

      await client.clearThreadChats(workspaceSlug);
      assert.strictEqual(requests[5].method, 'POST');
      assert.strictEqual(new URL(requests[5].url).pathname, '/api/v1/workspace/thread-clear-test/chat');
      assert.deepStrictEqual(JSON.parse(requests[5].body ?? '{}'), { message: '', mode: 'chat', reset: true });
    } finally {
      globalThis.fetch = originalFetch;
      Logger.error = originalLoggerError;
      Logger.info = originalLoggerInfo;
      StateManager.instance.setActiveThread(workspaceSlug, 'default');
      StateManager.instance.setActiveWorkspace(initialWorkspaceSlug);
      if (initialWorkspaceSlug) {
        StateManager.instance.setActiveThread(initialWorkspaceSlug, initialThreadSlug);
      }
    }
  });

  test('makes silent terminal command success and failure output explicit', async () => {
    await withAutomaticallyAllowedTool(async () => {
      const successCommand = process.platform === 'win32' ? 'exit /b 0' : 'exit 0';
      const failedCommand = process.platform === 'win32' ? 'exit /b 7' : 'exit 7';
      const success = await executeTool(
        'terminal_exec',
        { command: successCommand },
        createTerminalToolContext()
      );
      const failure = await executeTool(
        'terminal_exec',
        { command: failedCommand },
        createTerminalToolContext()
      );

      assert.deepStrictEqual(success, {
        ok: true,
        output: 'STDOUT: (empty)\nExit code: 0',
        structured: { stdoutEmpty: true },
      });
      assert.deepStrictEqual(failure, {
        ok: false,
        output: 'STDOUT: (empty)\nSTDERR: (empty)\nExit code: 7',
        structured: { stdoutEmpty: true },
      });
    });
  });

  test('normalizes PowerShell executable, wrapper, and -File path variants', () => {
    const command = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\\SysAudit\\Public\\Get-DiskReport.ps1';
    const variant = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\pwsh.exe -NoP -EP=RemoteSigned -File ./SysAudit/Public/Get-DiskReport.ps1';

    assert.notStrictEqual(normalizeTerminalCommandKey(command), normalizeTerminalCommandKey(variant));
    assert.strictEqual(normalizeTerminalVariantKey(command), normalizeTerminalVariantKey(variant));
    assert.strictEqual(
      normalizeTerminalVariantKey('powershell -EP Bypass -File .\\SysAudit\\Public\\Get-DiskReport.ps1'),
      normalizeTerminalVariantKey('powershell.exe -ExecutionPolicy=RemoteSigned -File SysAudit/Public/Get-DiskReport.ps1')
    );
  });

  test('detects silent terminal output from markers or missing stdout content', () => {
    assert.strictEqual(hasEmptyTerminalStdout('STDOUT: (empty)\nExit code: 0', undefined), true);
    assert.strictEqual(hasEmptyTerminalStdout('Exit code: 0', undefined), true);
    assert.strictEqual(hasEmptyTerminalStdout('STDOUT:\nDisk report\nExit code: 0', undefined), false);
  });

  test('skips equivalent successful terminal_exec variants with silent-output guidance', async function () {
    if (process.platform !== 'win32') this.skip();
    await withAutomaticallyAllowedTool(async () => {
      const prompts: string[] = [];
      const events: Array<{ type: string; payload?: unknown }> = [];
      const command = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "exit 0"';
      const variant = 'powershell -NoP -EP=RemoteSigned -Command "exit 0"';
      const client = createStreamingClient([
        `THOUGHT: Run the command.\nACTION: terminal_exec(${JSON.stringify({ command })})`,
        `THOUGHT: Try a different wrapper.\nACTION: terminal_exec(${JSON.stringify({ command: variant })})`,
        'FINAL_ANSWER: The command ran once.',
        'The command ran once.',
      ], prompts);

      await new Agent(client).run('workspace', 'Run the command once', (event) => events.push(event), undefined, {
        strategy: 'react',
        maxIterations: 8,
      });

      assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
      assert.match(prompts[2], /equivalent command variant already succeeded in iteration 1/);
      assert.match(prompts[2], /unchanged workspace state/);
      assert.match(prompts[2], /command produced no output/);
      assert.match(prompts[2], /edit workspace files with file_write/);
      assert.match(prompts[2], /Do not retry with wrapper or path spelling variants/);
    });
  });

  test('clears successful terminal_exec variant cache after file_write succeeds', async function () {
    if (process.platform !== 'win32') this.skip();
    await withAutomaticallyAllowedTool(async () => {
      const prompts: string[] = [];
      const events: Array<{ type: string; payload?: unknown }> = [];
      const command = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "exit 0"';
      const variant = 'powershell -NoP -EP=Bypass -Command "exit 0"';
      const client = createStreamingClient([
        `THOUGHT: Run the command.\nACTION: terminal_exec(${JSON.stringify({ command })})`,
        'THOUGHT: Update a workspace file.\nACTION: file_write({"path":"SysAudit/repeat-cache-reset.txt","content":"updated"})',
        `THOUGHT: Run an equivalent wrapper after the edit.\nACTION: terminal_exec(${JSON.stringify({ command: variant })})`,
        'FINAL_ANSWER: The command was rerun after the file update.',
        'The command was rerun after the file update.',
      ], prompts);

      await new Agent(client).run('workspace', 'Run, update, and rerun', (event) => events.push(event), undefined, {
        strategy: 'react',
        maxIterations: 8,
      });

      const toolCalls = events
        .filter((event) => event.type === 'tool_call')
        .map((event) => (event.payload as { tool: string }).tool);
      assert.deepStrictEqual(toolCalls, ['terminal_exec', 'file_write', 'terminal_exec']);
      assert.doesNotMatch(prompts[3], /equivalent command variant already succeeded/);
    });
  });

  test('stops after three consecutive blocked successful terminal_exec variants', async function () {
    if (process.platform !== 'win32') this.skip();
    await withAutomaticallyAllowedTool(async () => {
      const prompts: string[] = [];
      const events: Array<{ type: string; payload?: unknown }> = [];
      const commands = [
        'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "exit 0"',
        'powershell -NoP -EP Bypass -Command "exit 0"',
        'pwsh.exe -ExecutionPolicy=RemoteSigned -Command "exit 0"',
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -EP Bypass -Command "exit 0"',
      ];
      const calls = commands.map((command) =>
        `THOUGHT: Run a wrapper variant.\nACTION: terminal_exec(${JSON.stringify({ command })})`
      );
      const client = createStreamingClient([
        ...calls,
        'Stopped after repeated terminal calls.',
      ], prompts);

      await new Agent(client).run('workspace', 'Run and stop repeating the command', (event) => events.push(event), undefined, {
        strategy: 'react',
        maxIterations: 20,
      });

      assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 4);
      assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
      assert.strictEqual(prompts.length, 5);
      assert.match(prompts[4], /Loop detected: stopped after three consecutive repeated calls/);
      assert.match(prompts[4], /partial-progress result/i);
      assert.strictEqual(
        (events.find((event) => event.type === 'done')?.payload as { reason?: string }).reason,
        'loop_detected'
      );
    });
  });

  test('stops after three consecutive blocked read-only repeats', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const repeatedCall = 'THOUGHT: Inspect the target.\nACTION: list_directory({"path":"SysAudit"})';
    const client = createStreamingClient([
      repeatedCall,
      repeatedCall,
      repeatedCall,
      repeatedCall,
      'Stopped after repeated directory reads.',
    ], prompts);

    await new Agent(client).run('workspace', 'Inspect SysAudit', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 20,
    });

    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 4);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
    assert.strictEqual(prompts.length, 5);
    assert.match(prompts[4], /Loop detected: stopped after three consecutive repeated calls/);
    assert.match(prompts[4], /Report ONLY actions actually observed/);
    assert.strictEqual(
      (events.find((event) => event.type === 'done')?.payload as { reason?: string }).reason,
      'loop_detected'
    );
  });

  test('stops after three consecutive blocked repeats of a failed read-only call', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const call = 'THOUGHT: Inspect a missing directory.\nACTION: list_directory({"path":"missing-directory"})';
    const client = createStreamingClient([call, call, call, call, 'Stopped after repeated failures.'], prompts);

    await new Agent(client).run('workspace', 'Inspect the missing directory', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 20,
    });

    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 4);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
    assert.match(prompts[2], /Repeated identical list_directory call skipped after it failed/);
    assert.match(prompts[4], /partial-progress result/i);
    assert.strictEqual(
      (events.find((event) => event.type === 'done')?.payload as { reason?: string }).reason,
      'loop_detected'
    );
  });

  test('counts command-prefix blocks toward the three-strike loop guard', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const call = 'THOUGHT: Try the command.\nACTION: terminal_exec({"command":"invoke pwsh -Command Get-Date"})';
    const client = createStreamingClient([call, call, call, 'Stopped after blocked commands.'], prompts);

    await new Agent(client).run('workspace', 'Inspect the environment', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 20,
    });

    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 3);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 0);
    assert.match(prompts[3], /Loop detected: stopped after three consecutive repeated calls/);
    assert.strictEqual(
      (events.find((event) => event.type === 'done')?.payload as { reason?: string }).reason,
      'loop_detected'
    );
  });

  test('counts different guard types in the same three-strike sequence', async () => {
    const events: Array<{ type: string; payload?: unknown }> = [];
    const call = 'THOUGHT: Inspect a missing directory.\nACTION: list_directory({"path":"missing-directory"})';
    const prefix = 'THOUGHT: Try the command.\nACTION: terminal_exec({"command":"invoke pwsh -Command Get-Date"})';
    const client = createStreamingClient([call, call, prefix, call, 'Stopped after blocked calls.']);

    await new Agent(client).run('workspace', 'Inspect the environment', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 20,
    });

    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 4);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 1);
    assert.strictEqual(
      (events.find((event) => event.type === 'done')?.payload as { reason?: string }).reason,
      'loop_detected'
    );
  });

  test('allows a failed read-only call to execute again after a mutating tool', async () => {
    await withAutomaticallyAllowedTool(async () => {
      const events: Array<{ type: string; payload?: unknown }> = [];
      const call = 'THOUGHT: Inspect a missing directory.\nACTION: list_directory({"path":"missing-directory"})';
      const client = createStreamingClient([
        call,
        'THOUGHT: Check the environment.\nACTION: terminal_exec({"command":"echo failed-read-cache-reset"})',
        call,
        'FINAL_ANSWER: Inspection attempted.',
        'Inspection attempted.',
      ]);

      await new Agent(client).run('workspace', 'Inspect the directory', (event) => events.push(event), undefined, {
        strategy: 'react',
        maxIterations: 8,
      });

      assert.deepStrictEqual(
        events.filter((event) => event.type === 'tool_call').map((event) => (event.payload as { tool: string }).tool),
        ['list_directory', 'terminal_exec', 'list_directory']
      );
    });
  });

  test('surfaces a stubborn malformed response after the bounded format retries', async () => {
    const finalResponse = 'THOUGHT: I will keep describing the file instead of using a tool.';
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const client = createStreamingClient([finalResponse, finalResponse, finalResponse], prompts);

    await new Agent(client).run('workspace', 'Create a file', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 12,
    });

    assert.strictEqual(prompts.length, 3);
    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 3);
    assert.ok(events.some((event) => event.type === 'token' && (event.payload as { text?: string }).text === finalResponse));
    assert.ok(!events.some((event) => event.type === 'step_start' && (event.payload as { stepId?: string }).stepId === 'final-synthesize'));
  });

  test('returns a short plain final answer without a format retry', async () => {
    const prompts: string[] = [];
    const events: Array<{ type: string; payload?: unknown }> = [];
    const client = createStreamingClient([
      'FINAL_ANSWER: The answer is 42.',
      'The answer is 42.',
    ], prompts);

    await new Agent(client).run('workspace', 'What is the answer?', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 5,
    });

    assert.strictEqual(events.filter((event) => event.type === 'iteration').length, 1);
    assert.strictEqual(events.filter((event) => event.type === 'tool_call').length, 0);
    assert.strictEqual(prompts.length, 2);
  });

  test('rejects file_write without content instead of creating a generic fallback', () => {
    const result = decodeReActArguments('file_write', JSON.stringify({ path: 'output.txt' }), 'output.txt');

    assert.strictEqual(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /file_write.*content/i);
    }
  });

  test('keeps recent observations and trailing diagnostics within the context cap', () => {
    const longResult = `${'verbose output\n'.repeat(1_000)}Pester test failed: expected 1, received 0\nExit code: 1`;
    const observation = truncateObservation(`Tool terminal_exec returned:\n${longResult}`, 8_000);
    const context = formatObservationContext(
      [`older observation ${'x'.repeat(8_000)}`, observation, 'Most recent observation'],
      8_500
    );

    assert.ok(context.length <= 8_500);
    assert.ok(context.includes('Most recent observation'));
    assert.ok(context.includes('Pester test failed: expected 1, received 0'));
    assert.ok(context.includes('Exit code: 1'));
  });

  test('keeps think-block actions out of the parsed ReAct action', () => {
    const text = '<think>Do not run this: ACTION: file_write({"path":"bad","content":"bad"})</think>\nACTION: git_status({})';
    const content = extractReActContent(text);

    assert.match(content.reasoning, /Do not run this/);
    assert.deepStrictEqual(parseReActAction(content.actionText), { toolName: 'git_status', argsStr: '{}' });
    assert.strictEqual(parseReActAction('<think>ACTION: terminal_exec({"command":"bad"})</think>'), null);
  });

  test('clamps configurable iteration counts to one through twenty', () => {
    assert.strictEqual(normalizeMaxIterations(20), 20);
    assert.strictEqual(normalizeMaxIterations(50), 20);
    assert.strictEqual(normalizeMaxIterations(0), 1);
    assert.strictEqual(normalizeMaxIterations(Number.NaN), 5);
  });

  test('blocks repeated identical failures but permits changed commands and writes', () => {
    const guards = new ReActFailureGuards();
    const terminalArgs = { command: 'npm test' };
    guards.recordFailure('terminal_exec', terminalArgs);
    assert.match(guards.getRepeatFailureHint('terminal_exec', terminalArgs) ?? '', /skipped after it failed/);
    assert.strictEqual(guards.getRepeatFailureHint('terminal_exec', { command: 'npm run lint' }), undefined);

    const writeArgs = { path: 'same-file.txt', content: 'same content' };
    guards.recordFailure('file_write', writeArgs);
    assert.match(guards.getRepeatFailureHint('file_write', writeArgs) ?? '', /same path and content/);
    assert.strictEqual(
      guards.getRepeatFailureHint('file_write', { path: 'same-file.txt', content: 'changed content' }),
      undefined
    );

    const readArgs = { path: 'missing' };
    guards.recordFailure('list_directory', readArgs);
    assert.match(guards.getRepeatFailureHint('list_directory', readArgs) ?? '', /skipped after it failed/);
    guards.clearReadOnlyFailures();
    assert.strictEqual(guards.getRepeatFailureHint('list_directory', readArgs), undefined);
  });

  test('allows a failed terminal command again after a successful file write', () => {
    const guards = new ReActFailureGuards();
    const terminalArgs = { command: 'Test-ModuleManifest .\\Module.psd1' };

    guards.recordFailure('terminal_exec', terminalArgs);
    assert.match(guards.getRepeatFailureHint('terminal_exec', terminalArgs) ?? '', /skipped after it failed/);

    guards.recordSuccess('file_write', { path: 'Module.psd1', content: 'fixed manifest' });
    assert.strictEqual(guards.getRepeatFailureHint('terminal_exec', terminalArgs), undefined);

    guards.recordFailure('terminal_exec', terminalArgs);
    assert.match(guards.getRepeatFailureHint('terminal_exec', terminalArgs) ?? '', /skipped after it failed/);
  });

  test('skips identical successful file writes with a no-op pivot hint', () => {
    const guards = new ReActFailureGuards();
    const writeArgs = { path: 'same-file.txt', content: 'same content' };

    guards.recordSuccess('file_write', writeArgs);

    const hint = guards.getRepeatFailureHint('file_write', writeArgs);
    assert.match(hint ?? '', /already contains this exact content/);
    assert.match(hint ?? '', /move to the next step|different edit/i);
  });

  test('guards common shell-prefix hallucinations using the probed capabilities', () => {
    const capabilities = {
      platform: 'win32' as NodeJS.Platform,
      shell: 'C:\\Windows\\System32\\cmd.exe (ComSpec)',
      comSpec: 'C:\\Windows\\System32\\cmd.exe',
    };
    assert.match(getCommandPrefixGuard('invoke pwsh -Command Get-Date', capabilities) ?? '', /not a valid shell prefix/);
    assert.match(getCommandPrefixGuard('sudo dir', capabilities) ?? '', /not available.*Windows/);
    assert.match(getCommandPrefixGuard('mkdir -p output', capabilities) ?? '', /not cmd\.exe syntax/);
    assert.strictEqual(getCommandPrefixGuard('mkdir output', capabilities), undefined);
  });

  test('bounds stored observations while retaining the newest diagnostic tail', () => {
    const observations: string[] = [];
    appendBoundedObservation(observations, `old ${'x'.repeat(80)}`, 100, 3);
    appendBoundedObservation(observations, `new ${'y'.repeat(80)}`, 100, 3);
    appendBoundedObservation(observations, 'latest\nExit code: 1', 100, 3);

    assert.ok(observations.length <= 3);
    assert.ok(observations.reduce((total, item) => total + item.length, 0) <= 100);
    assert.ok(observations.join('\n').includes('Exit code: 1'));
  });

  test('injects runtime capabilities, emits per-iteration reasoning, and reports usage', async () => {
    const prompts: string[] = [];
    let call = 0;
    const client = {
      async streamChat(
        _workspaceSlug: string,
        options: { message: string },
        onChunk: (chunk: {
          id: string;
          type: string;
          textResponse: string;
          reasoningResponse?: string;
          close: boolean;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        }) => void
      ) {
        prompts.push(options.message);
        call++;
        onChunk({
          id: 'test',
          type: 'textResponse',
          textResponse: call === 1 ? '<think>Inspect the available evidence.</think>\nFINAL_ANSWER: complete' : 'Done.',
          reasoningResponse: call === 1 ? 'Reasoning token stream.' : undefined,
          close: true,
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        });
      },
    } as unknown as AnythingLLMClient;
    const events: Array<{ type: string; payload?: unknown }> = [];
    const agent = new Agent(client);

    await agent.run('workspace', 'Check the environment', (event) => events.push(event), undefined, {
      strategy: 'react',
      maxIterations: 30,
    });

    assert.ok(prompts[0].includes('RUNTIME CAPABILITY CONTRACT'));
    assert.ok(prompts[0].includes(`Platform: ${process.platform}`));
    assert.ok(prompts[0].includes('pwsh:'));
    assert.ok(prompts[0].includes('powershell:'));
    assert.ok(events.some((event) =>
      event.type === 'thinking' &&
      (event.payload as { iteration?: number }).iteration === 1 &&
      (event.payload as { text?: string }).text?.includes('Inspect the available evidence.')
    ));
    assert.ok(events.some((event) =>
      event.type === 'thinking' &&
      (event.payload as { iteration?: number }).iteration === 1 &&
      (event.payload as { text?: string }).text?.includes('Reasoning token stream.')
    ));
    const done = events.find((event) => event.type === 'done')?.payload as { tokensIn?: number; tokensOut?: number };
    assert.deepStrictEqual([done.tokensIn, done.tokensOut], [8, 4]);
    const plan = events.find((event) => event.type === 'plan_created')?.payload as { maxIterations: number };
    assert.strictEqual(plan.maxIterations, 20);
  });

  test('reports timed out and pre-aborted runs with distinct termination reasons', async () => {
    const timeoutClient = {
      async streamChat() {
        throw new AnythingLLMError('Request timeout after 100ms', 408, '/stream-chat');
      },
    } as unknown as AnythingLLMClient;
    const timeoutEvents: Array<{ type: string; payload?: unknown }> = [];
    await new Agent(timeoutClient).run('workspace', 'Test timeout', (event) => timeoutEvents.push(event), undefined, {
      strategy: 'react',
    });
    assert.strictEqual(
      (timeoutEvents.find((event) => event.type === 'error')?.payload as { reason?: string }).reason,
      'timeout'
    );

    const abortController = new AbortController();
    abortController.abort();
    const abortEvents: Array<{ type: string; payload?: unknown }> = [];
    await new Agent(timeoutClient).run('workspace', 'Test cancellation', (event) => abortEvents.push(event), abortController.signal, {
      strategy: 'react',
    });
    assert.strictEqual(
      (abortEvents.find((event) => event.type === 'error')?.payload as { reason?: string }).reason,
      'stream_aborted'
    );
  });
});
