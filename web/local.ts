import { actions } from '../server/actions.js';
import { createDemo } from '../server/demo.js';
import type { Engine } from '../shared.js';
import { createExternalEngine } from './external.js';
import { preferredConfig } from './providers.js';

function notify() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('pubky-swap-change'));
}

export function session(engine: Engine = createDemo(notify)) {
  const handle = actions(engine);
  return {
    engine,
    async request<T>(name: string, options?: RequestInit): Promise<T> {
      if (name === 'state') return engine.snapshot() as T;
      try {
        return (await handle(name, JSON.parse(String(options?.body ?? '{}')))) as T;
      } finally {
        notify();
      }
    },
    async close() {
      await engine.close();
    },
  };
}

let active: ReturnType<typeof session> | undefined;

export function currentSession() {
  return (active ??= session(createExternalEngine(preferredConfig())));
}

export async function changeSession(next: Engine | null, hash: string | null = 'swap') {
  const previous = active;
  try {
    await previous?.close();
  } finally {
    active = session(next ?? createExternalEngine(preferredConfig()));
    notify();
    if (hash !== null && typeof window !== 'undefined') window.location.hash = hash;
  }
}

export function startDemo() {
  return changeSession(createDemo(notify));
}
