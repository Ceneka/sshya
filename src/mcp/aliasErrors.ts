/**
 * Shared "unknown alias" response for every MCP tool.
 *
 * The command tools and the remote file tools must fail the same way:
 * `errorKind: "alias_not_found"` plus up to three fuzzy suggestions that are
 * filtered by the active allowlist. Keeping it here avoids drifting copies.
 */
import { findAliasSuggestions } from '../helpers/selectAlias';
import type { McpPolicy } from './policy';

export type AliasToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

/** Fuzzy candidates are hints only: never execute against a suggestion. */
export const aliasSuggestions = async (policy: McpPolicy, alias: string): Promise<string[]> =>
  (await findAliasSuggestions(alias, 25))
    .filter(candidate => policy.isAliasAllowed(candidate))
    .slice(0, 3);

export const aliasNotFound = async (policy: McpPolicy, alias: string): Promise<AliasToolResult> => {
  const suggestions = await aliasSuggestions(policy, alias);
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        ok: false,
        errorKind: 'alias_not_found',
        error: `Alias not found: ${alias}`,
        ...(suggestions.length > 0 ? { suggestions } : {}),
      }),
    }],
    isError: true,
  };
};
