import { currentSession } from './local.js';

export const browser = import.meta.env.MODE === 'pages' || import.meta.env.MODE === 'browser';
export class SignInRequired extends Error {}

export async function request<T>(name: string, options?: RequestInit): Promise<T> {
  if (browser) return currentSession().request<T>(name, options);
  const response = await fetch('/api/' + name, options);
  const result = await response.json();
  if (response.status === 401) throw new SignInRequired('Open the sign-in link printed by the Pubky Swap Web server.');
  if (!response.ok) throw new Error(result.error || 'Request failed.');
  return result;
}

export function post<T>(name: string, body: object): Promise<T> {
  return request<T>(name, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
