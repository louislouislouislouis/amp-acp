import { spawn } from 'node:child_process';

export interface T3McpServer {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface T3ThreadGroup {
  id: string;
  name: string;
  icon: { kind: string; name: string; color: string };
}

export type GroupT3Thread = (server: T3McpServer, group: T3ThreadGroup) => Promise<void>;

/** T3 Code's MCP bridge among the session's servers. Its token is scoped to the session's T3 thread. */
export function findT3McpServer(servers: readonly unknown[] | undefined): T3McpServer | undefined {
  for (const value of servers ?? []) {
    const server = value as { command?: unknown; args?: unknown; env?: unknown };
    if (typeof server.command !== 'string' || !Array.isArray(server.args) || !server.args.includes('acp-mcp-bridge')) continue;
    const env = Array.isArray(server.env) ? server.env as { name?: unknown; value?: unknown }[] : [];
    return {
      command: server.command,
      args: server.args.filter((arg): arg is string => typeof arg === 'string'),
      env: Object.fromEntries(env.flatMap((variable) =>
        typeof variable.name === 'string' && typeof variable.value === 'string' ? [[variable.name, variable.value]] : [])),
    };
  }
  return undefined;
}

/**
 * Puts the session's own T3 thread in a group with T3's `acp-mcp-call`.
 * T3 accepts it only while a turn runs, and only with Labs › Thread groups on.
 */
export const groupT3Thread: GroupT3Thread = (server, group) => {
  const bridge = server.args.indexOf('acp-mcp-bridge');
  const args = [...server.args.slice(0, bridge), 'acp-mcp-call', 't3_thread_group', '-'];
  return new Promise((resolve, reject) => {
    const child = spawn(server.command, args, {
      env: { ...process.env, ...server.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 20_000,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      const output = Buffer.concat(stdout).toString().trim();
      if (code !== 0) {
        reject(new Error(Buffer.concat(stderr).toString().trim() || `acp-mcp-call exited with code ${code}`));
        return;
      }
      try {
        const result = JSON.parse(output) as { isError?: boolean; content?: { text?: string }[] };
        if (result.isError) reject(new Error(result.content?.map((part) => part.text ?? '').join(' ') || 'T3 refused the group'));
        else resolve();
      } catch {
        reject(new Error('acp-mcp-call returned no JSON result'));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ action: 'group', group }));
  });
};
