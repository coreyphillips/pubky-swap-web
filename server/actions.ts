import { DEFAULT_PAYKIT_GATEWAY, PublicError, type Direction, type Engine } from '../shared.js';
import { resolvePaykitProfile } from '../protocol/paykit.js';

function direction(value: unknown): Direction {
  if (value === 'reverse' || value === 'submarine') return value;
  throw new PublicError('Choose reverse or submarine.');
}

function positiveSat(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 2_100_000_000_000_000) {
    throw new PublicError('Enter a valid ' + label + ' in whole sats.');
  }
  return value;
}

export function actions(engine: Engine) {
  const confirming = new Set<string>();
  return async function handle(name: string, body: Record<string, unknown>): Promise<unknown> {
    if (name === 'quote') {
      return engine.quote(direction(body.direction), positiveSat(body.amountSat, 'amount'));
    }
    if (name === 'prepare') {
      return engine.prepare(
        direction(body.direction),
        positiveSat(body.amountSat, 'amount'),
        positiveSat(body.maxFeeSat, 'maximum fee')
      );
    }
    if (name === 'confirm') {
      const id = body.id;
      if (typeof id !== 'string' || !id.trim()) throw new PublicError('Missing swap ID.');
      if (confirming.has(id)) throw new PublicError('Already confirming this swap.', 409);
      confirming.add(id);
      try {
        await engine.confirm(id);
        return { ok: true };
      } finally {
        confirming.delete(id);
      }
    }
    if (name === 'reconnect') {
      await engine.reconnect();
      return { ok: true };
    }
    if (name === 'paykit-resolve') {
      const pubky = body.pubky;
      const gateway = typeof body.gateway === 'string' && body.gateway.trim()
        ? body.gateway.trim()
        : DEFAULT_PAYKIT_GATEWAY;
      if (typeof pubky !== 'string' || !pubky.trim()) throw new PublicError('Enter a Pubky ID to resolve.');
      return resolvePaykitProfile(pubky, gateway);
    }
    throw new PublicError('Unknown action.', 404);
  };
}
