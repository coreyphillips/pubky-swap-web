import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

test('GitHub Pages build emits index.html with CSP policy', () => {
  assert.equal(existsSync('dist/pages/index.html'), true);
  const html = readFileSync('dist/pages/index.html', 'utf8');
  assert.ok(html.includes('Content-Security-Policy'));
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes('wasm-unsafe-eval'));
});

test('Standalone browser build bundles everything into one HTML file with hashed CSP', () => {
  assert.equal(existsSync('dist/browser/index.html'), true);
  const html = readFileSync('dist/browser/index.html', 'utf8');
  assert.ok(html.includes('Content-Security-Policy'));
  assert.ok(html.includes('sha256-'));
  assert.ok(html.includes('<script type="module">'));
  assert.ok(html.includes('<style>'));
  assert.ok(!html.includes('<script type="module" src='));
});
