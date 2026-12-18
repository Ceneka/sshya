import chalk from './lib/color';

/**
 * True when a command should emit machine-readable output.
 *
 * JSON is opt-in via `--json`, or can be forced for every command with the
 * `SSHYA_JSON=1` environment variable. Agents that shell out can set it once
 * and then parse every response.
 */
export const jsonEnabled = (explicit?: boolean): boolean => {
  if (explicit === true) {
    return true;
  }
  const env = process.env.SSHYA_JSON?.trim().toLowerCase();
  return env === '1' || env === 'true' || env === 'yes';
};

export const printJson = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
};

export const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/** Error classes can expose a stable machine-readable kind for JSON callers. */
export const errorKindOf = (err: unknown): string | undefined => {
  if (!err || typeof err !== 'object' || !('errorKind' in err)) {
    return undefined;
  }
  const kind = (err as { errorKind?: unknown }).errorKind;
  return typeof kind === 'string' ? kind : undefined;
};

export const hintOf = (err: unknown): string | undefined => {
  if (!err || typeof err !== 'object' || !('hint' in err)) {
    return undefined;
  }
  const hint = (err as { hint?: unknown }).hint;
  return typeof hint === 'string' && hint.length > 0 ? hint : undefined;
};

export interface CommandErrorDetails {
  hint?: string;
  suggestions?: string[];
}

/** Stable CLI JSON error envelope: every failure carries an errorKind. */
export const commandErrorPayload = (
  message: string,
  errorKind: string,
  details: CommandErrorDetails = {},
): Record<string, unknown> => ({
  ok: false,
  error: message,
  errorKind,
  ...(details.hint ? { hint: details.hint } : {}),
  ...(details.suggestions !== undefined ? { suggestions: details.suggestions } : {}),
});

export const fail = (message: string, code: number = 1): never => {
  console.error(chalk.red(message));
  process.exit(code);
};

/**
 * Fail with a machine-readable payload in JSON mode and the usual red line
 * otherwise. Used by commands that used to print human errors on stderr while
 * still promising `--json`.
 */
export const failCommand = (
  message: string,
  errorKind: string,
  json: boolean,
  details: CommandErrorDetails & { code?: number } = {},
): never => {
  if (json) {
    printJson(commandErrorPayload(message, errorKind, details));
  } else {
    console.error(chalk.red(message));
    if (details.suggestions && details.suggestions.length > 0) {
      console.error(chalk.grey(`Did you mean: ${details.suggestions.join(', ')}?`));
    }
    if (details.hint) {
      console.error(chalk.grey(`Hint: ${details.hint}`));
    }
  }
  process.exit(details.code ?? 1);
};

/** Print either a JSON payload or a human success message. */
export const printResult = (json: boolean, payload: unknown, message: string): void => {
  if (json) {
    printJson(payload);
    return;
  }
  console.log(chalk.green(message));
};
