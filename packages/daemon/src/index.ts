import { formatPairingUri } from '@shellgui/shared';
import { loadOrCreateConfig } from './config.js';
import { AgyAdapter } from './adapters/agyAdapter.js';
import { ClaudeAdapter } from './adapters/claudeAdapter.js';
import { SessionManager } from './sessions/sessionManager.js';
import { buildServer } from './server.js';

async function main() {
  const config = await loadOrCreateConfig();
  const sessionManager = new SessionManager({
    agy: new AgyAdapter(),
    claude: new ClaudeAdapter(),
  });

  const server = buildServer({ config, sessionManager });
  await server.listen({ host: config.host, port: config.port });

  const pairingUri = formatPairingUri({
    host: config.host,
    port: config.port,
    token: config.authToken,
  });

  console.log(`ShellGUI daemon listening on http://${config.host}:${config.port}`);
  console.log(`Projects root: ${config.projectsRoot}`);
  console.log(`Pairing URI:   ${pairingUri}`);

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Failed to start ShellGUI daemon:', err);
  process.exit(1);
});
