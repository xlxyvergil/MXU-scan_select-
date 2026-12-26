/** These snippets contain a bearer credential. Never persist them in MXU's
 * synced settings, the web dashboard, logs, history or the task environment. */
export function pairingConfig(exe: string, pid: number, token: string) {
  if (exe.startsWith('\\\\?\\')) exe = exe.slice(4);
  if (
    !/\\MaaFgo\.exe$/i.test(exe) ||
    !/^[a-z]:\\/i.test(exe) ||
    !/^[a-f0-9]{64}$/.test(token) ||
    !Number.isSafeInteger(pid) ||
    pid <= 0
  )
    throw Error('invalid_install');
  const root = exe.slice(0, exe.lastIndexOf('\\'));
  const command = root + '\\python\\python.exe';
  const args = ['-I', '-B', '-u', root + '\\agent\\maafgo_mcp.py'];
  const env = { MAAFGO_MCP_PID: String(pid), MAAFGO_MCP_TOKEN: token };
  const claude = JSON.stringify({ mcpServers: { maafgo: { command, args, env } } }, null, 2);
  const codex = [
    '[mcp_servers.maafgo]',
    'command = ' + JSON.stringify(command),
    'args = ' + JSON.stringify(args),
    '[mcp_servers.maafgo.env]',
    ...Object.entries(env).map(([key, value]) => key + ' = ' + JSON.stringify(value)),
  ].join('\n');
  return { codex, claude };
}
