// Minimal stdio MCP server for tests. argv[2]: "ok" (default) or "hang" (never answers).
// FAKE_PID_FILE: spawn a grandchild and record both pids. FAKE_CALL_FILE: append every called tool.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

if (process.env.FAKE_PID_FILE) {
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(process.env.FAKE_PID_FILE, JSON.stringify([process.pid, grandchild.pid]));
}

if (process.argv[2] === 'hang') {
  process.stdin.resume();
  setInterval(() => {}, 1000);
} else {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');

  const names = ['echo', 'env', 'big', 'image', 'fail', 'slow', 'die', 'do.it now', 'do_it now', 'x'.repeat(80)];
  const tools = names.map((name) => ({ name, description: name, inputSchema: { type: 'object' } }));
  const server = new Server({ name: 'fake', version: '1' }, { capabilities: { tools: {} } });
  // Two pages, to exercise pagination.
  server.setRequestHandler(ListToolsRequestSchema, (req) =>
    req.params?.cursor ? { tools: tools.slice(2) } : { tools: tools.slice(0, 2), nextCursor: 'p2' },
  );
  const text = (value) => ({ content: [{ type: 'text', text: value }] });
  server.setRequestHandler(CallToolRequestSchema, (req) => {
    const { name, arguments: args } = req.params;
    if (process.env.FAKE_CALL_FILE) fs.appendFileSync(process.env.FAKE_CALL_FILE, `${name}\n`);
    if (name === 'env') return text(JSON.stringify({ env: process.env, cwd: process.cwd() }));
    if (name === 'big') return text('a'.repeat(100_000));
    if (name === 'image') return { content: [{ type: 'image', data: 'aGk=', mimeType: 'image/png' }] };
    if (name === 'fail') return { ...text('nope'), isError: true };
    if (name === 'slow') return new Promise(() => {});
    if (name === 'die') process.exit(1);
    return text(`${name}:${args?.value ?? ''}`);
  });
  process.stderr.write('x'.repeat(200_000)); // must be drained by the client
  await server.connect(new StdioServerTransport());
}
