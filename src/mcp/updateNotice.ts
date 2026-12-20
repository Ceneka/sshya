import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import pkg from '../../package.json' with { type: 'json' };
import { isNewer } from '../update/check';
import {
  detectInstallMethod,
  formatMcpUpdateNote,
  resolveRealEntryPath,
  type InstallInfo,
} from '../update/install';

/**
 * One-time MCP update notice.
 *
 * Wraps `server.registerTool` before tools are registered (same pattern as
 * `instrumentToolCalls` in feedback.ts). The first non-`report_issue` reply
 * produced after a newer version is known (cached at startup or resolved by
 * the in-process background check) gets one extra text content item.
 *
 * `createMcpServer()` leaves this off unless `updateNotice` is passed;
 * `runMcpServer()` wires the real cache/background check.
 */

export interface McpUpdateNoticeOptions {
  /** Running version; defaults to package.json. */
  current?: string;
  /** Latest version already known from the cache; only newer versions notify. */
  latest?: string;
  /** Install info; defaults to detecting from the running entry. */
  install?: InstallInfo;
  /** Optional in-process check; resolves to the latest version once fetched. */
  check?: () => Promise<string | undefined>;
}

type ToolContent = { type: string; text?: string };
type ToolReply = { content?: ToolContent[]; isError?: boolean };
type AnyHandler = (...args: unknown[]) => unknown;

export const instrumentUpdateNotice = (server: McpServer, options: McpUpdateNoticeOptions): void => {
  const current = options.current ?? pkg?.version ?? '0.0.0';
  const install = options.install ?? detectInstallMethod(resolveRealEntryPath(process.argv[1]));
  let latest = options.latest && isNewer(options.latest, current) ? options.latest : undefined;
  let notified = false;

  const register = server.registerTool.bind(server) as (
    name: string,
    config: unknown,
    handler: AnyHandler,
  ) => unknown;

  (server as unknown as { registerTool: typeof register }).registerTool = (name, config, handler) =>
    register(name, config, async (...args: unknown[]) => {
      const reply = (await handler(...args)) as ToolReply;
      if (!notified && latest && name !== 'report_issue' && Array.isArray(reply?.content)) {
        const content = [
          ...reply.content,
          { type: 'text', text: formatMcpUpdateNote(current, latest, install) },
        ];
        // Mark only once the note is actually part of the reply.
        notified = true;
        return { ...reply, content };
      }
      return reply;
    });

  if (options.check) {
    const check = options.check;
    void Promise.resolve()
      .then(() => check())
      .then(result => {
        if (typeof result !== 'string' || !isNewer(result, current)) {
          return;
        }
        if (!latest || isNewer(result, latest)) {
          latest = result;
        }
      })
      .catch(() => {
        // A failed background check just leaves the notice off.
      });
  }
};
