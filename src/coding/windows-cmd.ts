/**
 * Starting a `.cmd` or `.bat` launcher (an npm-installed `claude` or `codex` on Windows) needs the shell, and the shell
 * reads the command line itself: each argument has to be quoted so that JSON, spaces and quotes arrive whole. Nothing
 * here runs a process; it builds the line `cmd.exe /d /s /c "<line>"` is given with verbatim arguments.
 */

/** Characters `cmd.exe` would still act on inside quotes, or that cannot be carried on one line. */
const UNSAFE = /[\r\n%\0]/u

/** Whether `file` is a batch launcher that needs the shell. */
export function isBatchLauncher(file: string): boolean {
  return /\.(?:cmd|bat)$/iu.test(file)
}

/**
 * @param program - the launcher's full path.
 * @param args - the arguments, each as the program should see it.
 * @returns the command line for `cmd.exe /d /s /c "<line>"`.
 * @throws Error when an argument holds a line break or `%`, which cmd.exe would change; install the tool's own executable instead.
 */
export function batchCommandLine(program: string, args: readonly string[]): string {
  const quote = (value: string): string => {
    if (UNSAFE.test(value)) throw new Error('an argument cannot be passed through a .cmd launcher')
    // Backslashes before a quote are doubled, quotes escaped, a trailing run of backslashes doubled (CommandLineToArgvW rules).
    return `"${value.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, '$1$1')}"`
  }
  return [program, ...args].map(quote).join(' ')
}
