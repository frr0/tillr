// Fast path for agy PreToolUse hook relay: avoid loading config/server/Fastify on every hook invocation.
if (process.argv[2] === 'agy-hook') {
  import('./tillrMcp/agyHook.js')
    .then(({ runAgyHook }) => runAgyHook())
    .then(
      () => process.exit(0),
      () => {
        process.stdout.write('{}');
        process.exit(0);
      },
    );
} else if (process.argv[2] === 'orch-runner') {
  import('./scheduler/orchRunner.js')
    .then(({ runOrchRunnerCli }) => runOrchRunnerCli(process.argv[3]))
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
} else {
  import('./cli.js').then(({ runCli }) =>
    runCli(process.argv.slice(2)).then(
      (code) => {
        // `serve` keeps the event loop alive; only exit explicitly for finished commands.
        if (code !== null) process.exit(code);
      },
      (err) => {
        console.error('Failed to start tillr daemon:', err);
        process.exit(1);
      },
    ),
  );
}
