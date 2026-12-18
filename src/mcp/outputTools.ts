import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodRawShape } from 'zod';
import {
  OutputReadError,
  READ_OUTPUT_MAX_CONTEXT,
  READ_OUTPUT_MAX_LIMIT,
  READ_OUTPUT_MAX_MAX_BYTES,
  loadOutputMeta,
  readOutput,
} from '../helpers/outputReader';
import type { McpPolicy } from './policy';

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

const ok = (data: unknown, isError = false): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data) ?? 'null' }],
  ...(isError ? { isError: true } : {}),
});

const failResult = (message: string, errorKind: string, hint?: string): ToolResult =>
  ok(
    {
      ok: false,
      error: message,
      errorKind,
      ...(hint ? { hint } : {}),
    },
    true,
  );

const aliasDenial = (policy: McpPolicy, alias: string): ToolResult =>
  failResult(
    `Alias "${alias}" is not allowed by this MCP server. Allowed aliases: ${policy.allowedAliasesLabel()}.`,
    'alias_not_allowed',
  );

const failure = (error: unknown): ToolResult => {
  if (error instanceof OutputReadError) {
    return failResult(error.message, error.errorKind, error.hint);
  }
  return failResult(error instanceof Error ? error.message : String(error), 'unknown');
};

/**
 * `read_output`: page or grep a saved truncated output without re-running the
 * command. Registered in every mode (including read-only and lock-store);
 * allowlist enforcement uses the alias stored in the spill metadata.
 */
export const registerOutputTools = async (server: McpServer, policy: McpPolicy): Promise<void> => {
  const { z } = await import('zod');
  const strict = <T extends ZodRawShape>(shape: T) => z.object(shape).strict();

  server.registerTool(
    'read_output',
    {
      description: 'Read a saved truncated output by id.',
      inputSchema: strict({
        id: z.string().min(1),
        stream: z.enum(['stdout', 'stderr']).optional(),
        offset: z.number().int().min(1).max(10_000_000).optional(),
        limit: z.number().int().min(1).max(READ_OUTPUT_MAX_LIMIT).optional(),
        tail: z.number().int().min(1).max(READ_OUTPUT_MAX_LIMIT).optional(),
        grep: z.string().optional(),
        context: z.number().int().min(0).max(READ_OUTPUT_MAX_CONTEXT).optional(),
        maxBytes: z.number().int().min(1).max(READ_OUTPUT_MAX_MAX_BYTES).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ id, stream, offset, limit, tail, grep, context, maxBytes }) => {
      let meta;
      try {
        meta = loadOutputMeta(id);
      } catch (error) {
        return failure(error);
      }
      if (!policy.isAliasAllowed(meta.alias)) {
        return aliasDenial(policy, meta.alias);
      }
      try {
        const result = await readOutput(id, {
          ...(stream !== undefined ? { stream } : {}),
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(tail !== undefined ? { tail } : {}),
          ...(grep !== undefined ? { grep } : {}),
          ...(context !== undefined ? { context } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
        });
        return ok(result);
      } catch (error) {
        return failure(error);
      }
    },
  );
};
