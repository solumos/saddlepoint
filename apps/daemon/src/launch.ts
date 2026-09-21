export function argumentValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

export function resolveDaemonWorkspace(
  args: string[],
  environment: NodeJS.ProcessEnv,
  cwd: string,
): string {
  return argumentValue(args, "--workspace")
    ?? environment.SADDLEPOINT_WORKSPACE
    ?? environment.INIT_CWD
    ?? cwd;
}
