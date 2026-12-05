/**
 * Process-level error handling shared by the CLI entrypoints.
 *
 * `sshya list --json | head -1` closes stdout after the first line. Without a
 * listener Node/Bun print an EPIPE stack and exit 1; the reader going away is
 * normal in shell pipelines, so exit quietly with success instead.
 */
export const installPipeErrorHandlers = (): void => {
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error?.code === 'EPIPE') {
      process.exit(0);
    }
    throw error;
  });

  process.stderr.on('error', (error: NodeJS.ErrnoException) => {
    if (error?.code !== 'EPIPE') {
      throw error;
    }
  });
};

/** Ctrl+D / closed stdin surfaces as ExitPromptError from src/lib/prompts. */
export const isExitPromptError = (error: unknown): boolean =>
  error instanceof Error && error.name === 'ExitPromptError';
