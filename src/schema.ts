import type { ZodType } from 'zod';

/**
 * Input shape accepted by `sshya add`, `sshya update`, `sshya import`, and the
 * MCP store-mutation tools.
 */
export interface ConnectionInput {
  alias: string;
  user: string;
  host: string;
  key_path?: string;
  port?: string | number;
  remote_path?: string;
  readonly?: boolean;
}

/** Thrown when add/update receive values the store must not accept. */
export class InvalidConnectionInputError extends Error {
  readonly errorKind = 'invalid_input';

  constructor(message: string) {
    super(message);
    this.name = 'InvalidConnectionInputError';
  }
}

/** C0 controls and DEL; tabs/newlines would corrupt aliases on disk. */
const ALIAS_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export const hasControlCharacters = (value: string): boolean => ALIAS_CONTROL_CHARS.test(value);

/**
 * Parse a port value. Strings must be plain decimal digits so values such as
 * `1e3`, `22.5`, or `abc` cannot reach ssh as `-p`.
 */
export const parsePortValue = (value: string | number): number | undefined => {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : undefined;
  }
  const trimmed = value.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    return undefined;
  }
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
};

export const isValidPortValue = (value: string | number | undefined): boolean =>
  value === undefined || parsePortValue(value) !== undefined;

/**
 * An empty interactive answer (`''` or whitespace) means "no port". Normalize
 * it to `undefined` before validation/conversion: `Number('')` is `0`, which
 * is not a valid port.
 */
export const normalizePortInput = (
  value: string | number | undefined,
): string | number | undefined => {
  if (typeof value === 'string' && value.trim() === '') {
    return undefined;
  }
  return value;
};

/**
 * Load the connection schema on demand.
 *
 * Zod is one of the most expensive modules to evaluate, and most CLI commands
 * never validate a new connection. Keeping the import inside this function
 * means `sshya run`, `list`, `show`, and even `--version` never pay for it; the
 * promise is cached so repeated validations reuse the same schema instance.
 */
let connectionSchemaPromise: Promise<ZodType<ConnectionInput>> | undefined;

export const loadConnectionSchema = (): Promise<ZodType<ConnectionInput>> => {
  connectionSchemaPromise ??= import('zod').then(({ z }) => z.object({
    // Trim before the length checks: `add '   ' root@x` used to store an empty
    // alias because min(1) ran against the untrimmed value.
    alias: z.string()
      .trim()
      .min(1, 'Alias is required.')
      .refine(value => !hasControlCharacters(value), 'Alias must not contain control characters.'),
    user: z.string().trim().min(1, 'User is required.'),
    host: z.string().trim().min(1, 'Host is required.'),
    key_path: z.string().optional(),
    port: z.union([z.string(), z.number()])
      .optional()
      .transform(value => normalizePortInput(value))
      .refine(isValidPortValue, 'Port must be an integer between 1 and 65535.'),
    remote_path: z.string().optional(),
    readonly: z.boolean().optional(),
  }));

  return connectionSchemaPromise;
};
