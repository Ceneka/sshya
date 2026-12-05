/**
 * Relay terminal signals to a detached child process group.
 *
 * CLI commands spawn ssh/scp with `detached: true` so a timeout can kill the
 * whole group (helpers included). That takes the child out of the terminal's
 * foreground group, so Ctrl+C no longer reaches it directly: without this
 * handler sshya dies and leaves the transfer/command running.
 */

export type SignalForwarder = (killChild: (signal: NodeJS.Signals) => void) => () => void;

export const FORWARDED_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const;

export const signalExitCode = (signal: NodeJS.Signals): number => {
  switch (signal) {
    case 'SIGHUP':
      return 129;
    case 'SIGINT':
      return 130;
    case 'SIGTERM':
      return 143;
    default:
      return 128;
  }
};

export const installSignalForwarding: SignalForwarder = (killChild) => {
  if (process.platform === 'win32') {
    return () => {};
  }

  const handlers = new Map<NodeJS.Signals, () => void>();
  let installed = true;

  const uninstall = (): void => {
    if (!installed) {
      return;
    }
    installed = false;
    for (const [signal, handler] of handlers) {
      process.removeListener(signal, handler);
    }
    handlers.clear();
  };

  for (const signal of FORWARDED_SIGNALS) {
    const handler = (): void => {
      // Forward first, then restore the default disposition by re-raising.
      killChild(signal);
      uninstall();
      // If another handler swallows the re-raised signal, do not hang forever.
      setTimeout(() => {
        process.exit(signalExitCode(signal));
      }, 1000);
      try {
        process.kill(process.pid, signal);
      } catch {
        process.exit(signalExitCode(signal));
      }
    };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }

  return uninstall;
};
