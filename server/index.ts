#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { PublicError, type Engine } from '../shared.js';
import { actions } from './actions.js';
import { createDemo } from './demo.js';
import { startHttp } from './http.js';
import { createServerEngine } from './wallet.js';

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log(
      'Usage: pubky-swap-web [--demo | --quotes | --wallet]\n' +
        'Set PUBKY_SWAP_PROVIDER for --quotes, or PUBKY_SWAP_CONFIG to a TOML file for --wallet. Default mode is demo.'
    );
    return;
  }
  const mode = args[0]?.slice(2) ?? process.env.PUBKY_SWAP_MODE ?? 'demo';
  if (
    args.length > 1 ||
    (args[0] && !args[0].startsWith('--')) ||
    (mode !== 'demo' && mode !== 'quotes' && mode !== 'wallet')
  ) {
    throw new PublicError('Choose --demo, --quotes or --wallet.');
  }
  const port = Number(process.env.PUBKY_SWAP_PORT ?? 3132);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new PublicError('Use a port from 1024 to 65535.');
  }

  process.umask(0o077);
  let http: Awaited<ReturnType<typeof startHttp>> | undefined;
  const notify = () => http?.notify();
  const engine: Engine =
    mode === 'demo' ? createDemo(notify) : await createServerEngine({ ...process.env }, mode, notify);

  let closing = false;
  async function close() {
    if (closing) return;
    closing = true;
    try {
      await http?.close();
    } finally {
      await engine.close();
    }
  }

  try {
    http = await startHttp({
      mode,
      port,
      docker: process.env.PUBKY_SWAP_DOCKER === '1',
      webRoot: fileURLToPath(new URL('../web', import.meta.url)),
      snapshot: () => engine.snapshot(),
      action: actions(engine),
    });
    console.log('Pubky Swap Web (' + mode + ') ' + http.url);
    if (mode === 'wallet') {
      console.log('Keep this single-use link private. To issue a fresh link, run kill -HUP ' + process.pid);
      process.on('SIGHUP', () => {
        if (!closing) console.log('Sign in ' + http!.issueLink());
      });
    }
    for (const signal of ['SIGTERM', 'SIGINT']) {
      process.on(signal, () => {
        close().catch(() => {
          process.exitCode = 1;
          console.error('Check the wallet before restarting.');
        });
      });
    }
  } catch (err) {
    await close();
    throw err;
  }
}

main().catch(error => {
  process.exitCode = 1;
  console.error(
    error instanceof PublicError
      ? error.message
      : error?.code === 'EADDRINUSE'
        ? 'Port in use. Set PUBKY_SWAP_PORT to a free port.'
        : 'Unable to start Pubky Swap Web. Check configuration, credentials and node connectivity.'
  );
});
