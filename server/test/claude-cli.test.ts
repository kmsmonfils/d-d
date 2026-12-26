import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ClaudeCliProvider, toCliPrompt } from '../src/adapters/llm/claude-cli.js';

/** A stand-in `claude` binary that prints a fixed JSON result. */
function fakeClaude(json: object, exitCode = 0): string {
  const dir = mkdtempSync(join(tmpdir(), 'fake-claude-'));
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!/bin/sh\ncat >/dev/null\necho '${JSON.stringify(json)}'\nexit ${exitCode}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

describe('ClaudeCliProvider', () => {
  it('toCliPrompt splits system and renders multi-turn as a transcript', () => {
    expect(
      toCliPrompt([
        { role: 'system', content: 'S' },
        { role: 'user', content: 'U1' },
        { role: 'assistant', content: 'A1' },
      ]),
    ).toEqual({ system: 'S', prompt: 'User:\nU1\n\nAssistant:\nA1' });
    expect(toCliPrompt([{ role: 'user', content: 'only' }]).prompt).toBe('only');
  });

  it('returns validated structured_output', async () => {
    const p = new ClaudeCliProvider(
      fakeClaude({ is_error: false, structured_output: { n: 3 }, usage: { input_tokens: 5, output_tokens: 2 } }),
    );
    const res = await p.completeStructured({
      model: 'claude-haiku-5-5',
      schema: z.object({ n: z.number() }),
      schemaName: 'N',
      messages: [{ role: 'user', content: 'x' }],
    });
    expect(res.data).toEqual({ n: 3 });
    expect(res.tokensIn).toBe(5);
    expect(res.costUsd).toBeNull();
  });

  it('throws when the CLI reports an error', async () => {
    const p = new ClaudeCliProvider(fakeClaude({ is_error: true, result: 'not logged in' }, 1));
    await expect(
      p.complete({ model: 'm', messages: [{ role: 'user', content: 'x' }] }),
    ).rejects.toThrow(/claude -p failed/);
  });
});
