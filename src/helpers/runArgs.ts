import type { Command } from 'commander';

/**
 * One CLI option definition as far as argv scanning is concerned. Negated
 * flags (`--no-foo`) are their own option with no value.
 */
export interface CliOptionSpec {
  names: readonly string[];
  /** Option requires a following value (`--opt <value>`). */
  required?: boolean;
  /** Option takes an optional value (`--opt [value]`). */
  optional?: boolean;
}

/** Extract the flag names and value arity from a Commander command. */
export const optionSpecsFor = (
  command: Pick<Command, 'options'>,
): CliOptionSpec[] =>
  command.options.map(option => ({
    names: [option.short, option.long].filter(
      (name): name is string => typeof name === 'string' && name.length > 0,
    ),
    required: option.required === true,
    optional: option.optional === true,
  }));

const maybeOption = (arg: string): boolean => arg.length > 1 && arg[0] === '-';

// Same special case as Commander: a negative number is a value, not an option.
const NEGATIVE_NUMBER = /^-(\d+|\d*\.\d+)(e[+-]?\d+)?$/i;

const findSpec = (specs: readonly CliOptionSpec[], name: string): CliOptionSpec | undefined =>
  specs.find(spec => spec.names.includes(name));

/**
 * Number of tokens an option occurrence consumes (1, or 2 when it takes a
 * separate value). Mirrors the subset of Commander's parseOptions that matters
 * for finding the first positional token.
 */
const optionTokenLength = (
  specs: readonly CliOptionSpec[],
  token: string,
  next: string | undefined,
): number => {
  if (token.startsWith('--')) {
    const eq = token.indexOf('=');
    if (eq !== -1) {
      // `--opt=value` (or unknown `--x=y`): the value is attached.
      return 1;
    }
    const spec = findSpec(specs, token);
    if (!spec) {
      return 1;
    }
    if (spec.required) {
      return 2;
    }
    if (spec.optional) {
      const hasValue = next !== undefined
        && next !== '--'
        && (!maybeOption(next) || NEGATIVE_NUMBER.test(next));
      return hasValue ? 2 : 1;
    }
    return 1;
  }

  // Short option or cluster, e.g. `-p 22`, `-p22`, or `-abc`.
  for (let index = 1; index < token.length; index += 1) {
    const spec = findSpec(specs, `-${token[index]}`);
    if (!spec) {
      return 1;
    }
    if (spec.required) {
      return index < token.length - 1 ? 1 : 2;
    }
    if (spec.optional) {
      if (index < token.length - 1) {
        return 1;
      }
      const hasValue = next !== undefined
        && next !== '--'
        && (!maybeOption(next) || NEGATIVE_NUMBER.test(next));
      return hasValue ? 2 : 1;
    }
  }
  return 1;
};

/**
 * Insert a `--` separator before the first positional token after `run`/`exec`'s
 * alias, unless one is already present. Everything after that token belongs to
 * the remote command, even when it looks like an sshya option (`ls -la`,
 * `tail -n 50`, `ls -t`). Options before the command still belong to sshya.
 */
export const insertRunCommandSeparator = (
  argv: string[],
  runOptions: readonly CliOptionSpec[],
  runNames: readonly string[] = ['run', 'exec'],
  rootOptions: readonly CliOptionSpec[] = [],
): string[] => {
  // Find the subcommand token, skipping global options.
  let index = 0;
  let subcommand: string | undefined;
  while (index < argv.length) {
    const token = argv[index]!;
    if (token === '--') {
      return argv;
    }
    if (maybeOption(token)) {
      index += optionTokenLength(rootOptions, token, argv[index + 1]);
      continue;
    }
    subcommand = token;
    break;
  }
  if (!subcommand || !runNames.includes(subcommand)) {
    return argv;
  }

  let aliasSeen = false;
  index += 1;
  while (index < argv.length) {
    const token = argv[index]!;
    if (token === '--') {
      // Already separated (either before the alias or before the command).
      return argv;
    }
    if (maybeOption(token)) {
      index += optionTokenLength(runOptions, token, argv[index + 1]);
      continue;
    }
    if (!aliasSeen) {
      aliasSeen = true;
      index += 1;
      continue;
    }
    return [...argv.slice(0, index), '--', ...argv.slice(index)];
  }
  return argv;
};
