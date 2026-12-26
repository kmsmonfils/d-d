import { spawn } from 'node:child_process';
import type {
  LLMProvider,
  ModelInfo,
  CompletionRequest,
  CompletionResult,
  StructuredRequest,
  StructuredResult,
  ChatMessage,
} from '@devdigest/shared';
import { withTimeout } from '../../platform/resilience.js';
import { toJsonSchema, parseWithRepair } from '../../platform/structured.js';
import { ExternalServiceError } from '../../platform/errors.js';

// The CLI starts a whole agent session per call, so it is much slower than the API.
const DEFAULT_TIMEOUT = 300_000;

type CliResult = {
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  usage?: { input_tokens?: number; output_tokens?: number };
};

/** System messages go to --system-prompt; the rest become one transcript on stdin. */
export function toCliPrompt(messages: ChatMessage[]): { system: string; prompt: string } {
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const rest = messages.filter((m) => m.role !== 'system');
  const prompt =
    rest.length === 1
      ? rest[0]!.content
      : rest.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}:\n${m.content}`).join('\n\n');
  return { system, prompt };
}

/**
 * Local-dev only: runs Anthropic models through the user's logged-in Claude
 * Code (`claude -p`) instead of an API key. Enabled by ANTHROPIC_USE_CLAUDE_CLI=true.
 * Never use in a deployed/shared build — it bills the local user's subscription.
 */
export class ClaudeCliProvider implements LLMProvider {
  readonly id = 'anthropic' as const;

  constructor(private readonly bin = 'claude') {}

  async listModels(): Promise<ModelInfo[]> {
    // shortcut: static list, the CLI has no models endpoint; update when new models ship.
    return ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'].map((id) => ({
      id,
      provider: 'anthropic' as const,
      label: id,
    }));
  }

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const { system, prompt } = toCliPrompt(req.messages);
    const res = await this.run(req.model, system, prompt, undefined, req.timeoutMs);
    return {
      text: res.result ?? '',
      model: req.model,
      tokensIn: res.usage?.input_tokens ?? 0,
      tokensOut: res.usage?.output_tokens ?? 0,
      costUsd: null, // covered by the subscription, not billed per token
    };
  }

  async completeStructured<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
    const schema = JSON.stringify(toJsonSchema(req.schema, req.schemaName).schema);
    const maxRetries = req.maxRetries ?? 2;
    const messages = [...req.messages];
    let tokensIn = 0;
    let tokensOut = 0;
    let lastRaw = '';

    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      const { system, prompt } = toCliPrompt(messages);
      const res = await this.run(req.model, system, prompt, schema, req.timeoutMs);
      tokensIn += res.usage?.input_tokens ?? 0;
      tokensOut += res.usage?.output_tokens ?? 0;
      lastRaw =
        res.structured_output !== undefined
          ? JSON.stringify(res.structured_output)
          : (res.result ?? '');

      const parsed = parseWithRepair(req.schema, lastRaw);
      if (parsed.ok) {
        return {
          data: parsed.data,
          model: req.model,
          tokensIn,
          tokensOut,
          costUsd: null,
          raw: lastRaw,
          attempts: attempt,
        };
      }
      messages.push({ role: 'assistant', content: lastRaw });
      messages.push({ role: 'user', content: parsed.repromptMessage });
    }

    throw new ExternalServiceError('Claude CLI structured output failed schema validation', {
      raw: lastRaw,
    });
  }

  async embed(): Promise<number[][]> {
    throw new ExternalServiceError(
      'Anthropic does not provide embeddings; use the OpenAI Embedder.',
    );
  }

  private run(
    model: string,
    system: string,
    prompt: string,
    jsonSchema: string | undefined,
    timeoutMs = DEFAULT_TIMEOUT,
  ): Promise<CliResult> {
    // No tools, no MCP, no user/project settings: a pure completion, nothing can touch the disk.
    const args = [
      '-p',
      '--output-format', 'json',
      '--model', model,
      '--tools', '',
      '--strict-mcp-config',
      '--setting-sources', '',
      '--no-session-persistence',
    ];
    if (system) args.push('--system-prompt', system);
    if (jsonSchema) args.push('--json-schema', jsonSchema);

    const child = spawn(this.bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const done = new Promise<CliResult>((resolve, reject) => {
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', (e) =>
        reject(new ExternalServiceError(`Could not start "${this.bin}": ${e.message}`)),
      );
      child.on('close', (code) => {
        let parsed: CliResult | undefined;
        try {
          parsed = JSON.parse(out) as CliResult;
        } catch {
          // fall through to the error below
        }
        if (code !== 0 || !parsed || parsed.is_error) {
          reject(
            new ExternalServiceError(`claude -p failed (exit ${code})`, {
              stderr: err.slice(-2000),
              result: parsed?.result,
            }),
          );
          return;
        }
        resolve(parsed);
      });
    });
    child.stdin.end(prompt);
    return withTimeout(done, timeoutMs).catch((e) => {
      child.kill();
      throw e;
    });
  }
}
