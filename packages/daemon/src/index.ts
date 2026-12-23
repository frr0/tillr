import { runCli } from './cli.js';

runCli(process.argv.slice(2)).then(
  (code) => {
    // `serve` keeps the event loop alive; only exit explicitly for finished commands.
    if (code !== null) process.exit(code);
  },
  (err) => {
    console.error('Failed to start tillr daemon:', err);
    process.exit(1);
  },
);
