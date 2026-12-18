import fs from 'fs';
import { expandHomePath } from '../dbPath';

export const MAX_SECRETS = 16;
export const MAX_SECRET_BYTES = 64 * 1024;

const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface SecretValue {
  name: string;
  value: string;
}

/** Invalid secret input; maps to errorKind `invalid_input`. */
export class SecretError extends Error {
  readonly errorKind = 'invalid_input' as const;
  readonly hint?: string;

  constructor(message: string, hint?: string) {
    super(message);
    this.name = 'SecretError';
    this.hint = hint;
  }
}

export const secretTtyError = (): SecretError =>
  new SecretError(
    'Secrets cannot be used with a remote TTY: the pseudo-terminal line discipline would echo the piped secret.',
    'Drop --tty (CLI) or set tty: false (MCP) when passing secrets.',
  );

const validateSecretName = (name: string): void => {
  if (!SECRET_NAME_RE.test(name)) {
    throw new SecretError(
      `Invalid secret name "${name}": expected letters, digits, and underscores, not starting with a digit.`,
    );
  }
  if (name.startsWith('__sshya')) {
    throw new SecretError(`Invalid secret name "${name}": names starting with "__sshya" are reserved.`);
  }
};

const validateSecretNameList = (names: readonly string[]): void => {
  if (names.length > MAX_SECRETS) {
    throw new SecretError(`Too many secrets (${names.length}); at most ${MAX_SECRETS} are supported.`);
  }
  const seen = new Set<string>();
  for (const name of names) {
    validateSecretName(name);
    if (seen.has(name)) {
      throw new SecretError(`Duplicate secret name "${name}".`);
    }
    seen.add(name);
  }
};

const validateSecretValue = (name: string, value: string): void => {
  if (value.includes('\0')) {
    throw new SecretError(
      `Secret "${name}" contains a NUL byte, which shells cannot store in an environment variable.`,
    );
  }
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > MAX_SECRET_BYTES) {
    throw new SecretError(
      `Secret "${name}" is ${bytes} bytes; the maximum is ${MAX_SECRET_BYTES} bytes (64 KiB).`,
    );
  }
};

export const validateSecrets = (secrets: readonly SecretValue[]): void => {
  validateSecretNameList(secrets.map(secret => secret.name));
  for (const secret of secrets) {
    validateSecretValue(secret.name, secret.value);
  }
};

/**
 * Encode the stdin preamble header: for each secret in order, one ASCII
 * decimal byte count, a newline, and the exact UTF-8 bytes (no extra newline).
 * The values never travel in the remote command or argv.
 */
export const encodeSecretsHeader = (secrets: readonly SecretValue[]): Buffer => {
  validateSecrets(secrets);
  const chunks: Buffer[] = [];
  for (const secret of secrets) {
    const bytes = Buffer.from(secret.value, 'utf8');
    chunks.push(Buffer.from(`${bytes.length}\n`, 'ascii'), bytes);
  }
  return Buffer.concat(chunks);
};

/**
 * Remote shell preamble that reads each length-prefixed secret back from
 * stdin. `read` consumes one line byte by byte and `dd bs=1 count=N` reads
 * exactly N bytes without buffering the user's stdin. The trailing `x` keeps
 * command substitution from stripping trailing newlines before `${NAME%x}`.
 */
export const buildSecretsPreamble = (secrets: readonly { name: string }[]): string => {
  validateSecretNameList(secrets.map(secret => secret.name));
  if (secrets.length === 0) {
    return '';
  }
  const lines = secrets.map(({ name }) =>
    `IFS= read -r __sshya_n || exit 97; ${name}=$(dd bs=1 count="$__sshya_n" 2>/dev/null; printf x); ${name}=\${${name}%x}; export ${name}`,
  );
  lines.push('unset __sshya_n');
  return lines.join('\n');
};

export const stripOneTrailingNewline = (value: string): string => {
  if (value.endsWith('\r\n')) {
    return value.slice(0, -2);
  }
  if (value.endsWith('\n')) {
    return value.slice(0, -1);
  }
  return value;
};

export const parseSecretFileArg = (spec: string): { name: string; filePath: string } => {
  const equals = spec.indexOf('=');
  if (equals <= 0 || equals === spec.length - 1) {
    throw new SecretError('Invalid --secret-file value: expected NAME=PATH.');
  }
  const name = spec.slice(0, equals);
  validateSecretName(name);
  return { name, filePath: spec.slice(equals + 1) };
};

export const parseSecretEnvArg = (spec: string): { name: string; localVar: string } => {
  const equals = spec.indexOf('=');
  const name = equals === -1 ? spec : spec.slice(0, equals);
  const localVar = equals === -1 ? spec : spec.slice(equals + 1);
  if (!name || !localVar) {
    throw new SecretError('Invalid --secret-env value: expected NAME or NAME=LOCALVAR.');
  }
  validateSecretName(name);
  return { name, localVar };
};

export const readSecretFile = (name: string, filePath: string): SecretValue => {
  validateSecretName(name);
  if (filePath.length === 0) {
    throw new SecretError(`Secret file path for "${name}" is empty.`);
  }
  const resolved = expandHomePath(filePath) ?? filePath;
  let raw: string;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new SecretError(`Could not read secret file for "${name}" (${resolved}): ${detail}`);
  }
  const value = stripOneTrailingNewline(raw);
  validateSecretValue(name, value);
  return { name, value };
};

/** Load an MCP `secretFiles` map (NAME -> local path) in object order. */
export const loadSecretFiles = (secretFiles: Readonly<Record<string, string>>): SecretValue[] => {
  const entries = Object.entries(secretFiles);
  validateSecretNameList(entries.map(([name]) => name));
  return entries.map(([name, filePath]) => readSecretFile(name, filePath));
};

export interface CliSecretOptions {
  secretFiles?: readonly string[];
  secretEnvs?: readonly string[];
}

/** Load the CLI `--secret-file` / `--secret-env` specs (files first, then env). */
export const loadCliSecrets = (
  options: CliSecretOptions,
  env: NodeJS.ProcessEnv = process.env,
): SecretValue[] => {
  const fileSpecs = (options.secretFiles ?? []).map(parseSecretFileArg);
  const envSpecs = (options.secretEnvs ?? []).map(parseSecretEnvArg);
  const names = [...fileSpecs, ...envSpecs].map(spec => spec.name);
  validateSecretNameList(names);

  const secrets: SecretValue[] = [];
  for (const spec of fileSpecs) {
    secrets.push(readSecretFile(spec.name, spec.filePath));
  }
  for (const spec of envSpecs) {
    const value = env[spec.localVar];
    if (value === undefined) {
      const flag = spec.localVar === spec.name ? spec.name : `${spec.name}=${spec.localVar}`;
      throw new SecretError(
        `Local environment variable "${spec.localVar}" is not set (for --secret-env ${flag}).`,
      );
    }
    validateSecretValue(spec.name, value);
    secrets.push({ name: spec.name, value });
  }
  return secrets;
};

const MIN_REDACT_BYTES = 4;
const MIN_REDACT_LINE_BYTES = 8;

interface RedactionRule {
  pattern: string;
  marker: string;
}

const buildRedactionRules = (secrets: readonly SecretValue[]): RedactionRule[] => {
  const rules: RedactionRule[] = [];
  const seen = new Set<string>();
  const add = (pattern: string, marker: string): void => {
    if (pattern.length === 0 || seen.has(pattern)) {
      return;
    }
    seen.add(pattern);
    rules.push({ pattern, marker });
  };

  for (const secret of secrets) {
    const marker = `[REDACTED:${secret.name}]`;
    if (Buffer.byteLength(secret.value, 'utf8') >= MIN_REDACT_BYTES) {
      add(secret.value, marker);
    }
    if (secret.value.includes('\n')) {
      for (const line of secret.value.split(/\r?\n/)) {
        if (line.length > 0 && Buffer.byteLength(line, 'utf8') >= MIN_REDACT_LINE_BYTES) {
          add(line, marker);
        }
      }
    }
  }

  // Longest patterns first so a full multiline secret wins over one of its
  // own lines and a longer secret is never partially replaced by a shorter one.
  return rules
    .map((rule, index) => ({ rule, index }))
    .sort((a, b) => {
      const diff = Buffer.byteLength(b.rule.pattern, 'utf8') - Buffer.byteLength(a.rule.pattern, 'utf8');
      return diff !== 0 ? diff : a.index - b.index;
    })
    .map(entry => entry.rule);
};

/**
 * Replace secret values in captured output. Values shorter than 4 bytes are
 * left alone; multiline secrets also redact each non-empty line >= 8 bytes.
 */
export const redactSecrets = (
  text: string,
  secrets: readonly SecretValue[],
): { text: string; redacted: boolean } => {
  if (text.length === 0 || secrets.length === 0) {
    return { text, redacted: false };
  }
  let output = text;
  let redacted = false;
  for (const rule of buildRedactionRules(secrets)) {
    if (!output.includes(rule.pattern)) {
      continue;
    }
    redacted = true;
    output = output.split(rule.pattern).join(rule.marker);
  }
  return { text: output, redacted };
};
