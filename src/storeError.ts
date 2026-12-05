/**
 * Store failures with a stable `errorKind`.
 *
 * This module is intentionally tiny and dependency-free: `index.ts` imports it
 * to print a clean error for a corrupt or busy store without loading the store
 * implementation (and its fs/normalization graph) on every CLI run.
 */
export type StoreErrorKind =
  /** The file exists but is not a JSON array of connection objects. */
  | 'store_invalid'
  /** The store could not be read, written, or locked (permissions, ENOSPC, ...). */
  | 'io_error'
  /** Another process kept the store lock past the wait budget. */
  | 'store_locked';

const STORE_ERROR_KINDS: ReadonlySet<string> = new Set(['store_invalid', 'io_error', 'store_locked']);

export class StoreError extends Error {
  readonly errorKind: StoreErrorKind;
  readonly hint?: string;

  constructor(message: string, errorKind: StoreErrorKind, hint?: string) {
    super(message);
    this.name = 'StoreError';
    this.errorKind = errorKind;
    if (hint) {
      this.hint = hint;
    }
  }
}

/**
 * Duck-typed on purpose: duplicated module instances (Bun's bundler can inline
 * more than one copy) must still be recognized by the CLI/MCP error handlers.
 */
export const isStoreError = (err: unknown): err is StoreError => {
  if (!(err instanceof Error)) {
    return false;
  }
  const kind = (err as { errorKind?: unknown }).errorKind;
  return typeof kind === 'string' && STORE_ERROR_KINDS.has(kind);
};
