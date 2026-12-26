import * as assert from 'assert';
import { suite, test } from 'mocha';
import { Agent, decodeReActArguments, formatObservationContext, parseReActAction, truncateObservation } from '../agent';
import type { AnythingLLMClient } from '../anythingllmClient';

suite('Agent ReAct parsing and observations', () => {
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
});
