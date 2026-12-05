/**
 * Interactive prompt cancellation (Ctrl+C or Esc).
 *
 * Cancelling a prompt is not a command failure: report it on stderr (stdout may
 * be JSON), restore the conventional shell exit code, and let the prompt's own
 * cleanup put the terminal back in cooked mode before this exits.
 */

export const PROMPT_CANCELLED_EXIT_CODE = 130;

/**
 * `src/lib/prompts` rejects with `ExitPromptError` when the user cancels.
 * Match by name so this helper does not pull the prompts module into command
 * graphs that never open a prompt (it is imported by the alias picker, which
 * every connection command loads).
 */
export const isPromptCancellation = (error: unknown): boolean =>
  error instanceof Error && error.name === 'ExitPromptError';

/** Write the cancellation notice to stderr and exit with 130. */
export const cancelPrompt = (): never => {
  process.stderr.write('\nCancelled by user.\n');
  process.exit(PROMPT_CANCELLED_EXIT_CODE);
};
