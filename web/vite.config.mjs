import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import wasm from 'vite-plugin-wasm';

function withPolicy(html, script = "'self'", style = "'self'", assets = "'self'") {
  const policy = [
    "default-src 'none'",
    `script-src ${script} 'wasm-unsafe-eval'`,
    `style-src ${style}`,
    `font-src ${assets}`,
    `img-src ${assets} data:`,
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "connect-src 'self' https: wss: http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*",
  ].join('; ');
  return html.replace(
    '<head>',
    `<head>
    <meta http-equiv="Content-Security-Policy" content="${policy}" />
    <meta name="referrer" content="no-referrer" />`
  );
}

const digest = text => "'sha256-" + createHash('sha256').update(text).digest('base64') + "'";

function standalone() {
  return {
    name: 'standalone-html',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const html = bundle['index.html'];
        const chunks = Object.values(bundle).filter(item => item.type === 'chunk');
        const styles = Object.values(bundle).filter(item => item.fileName.endsWith('.css'));
        if (
          !html ||
          chunks.length !== 1 ||
          styles.length !== 1 ||
          chunks[0].imports.length ||
          chunks[0].dynamicImports.length
        ) {
          this.error('Expected a single standalone module and stylesheet.');
        }
        const icon = readFileSync(new URL('public/icon.svg', import.meta.url)).toString('base64');
        const script = chunks[0].code.replace(/<\/script/gi, match => '<\\/' + match.slice(2));
        const style = String(styles[0].source);
        const page = String(html.source)
          .replace('href="./icon.svg"', 'href="data:image/svg+xml;base64,' + icon + '"')
          .replace(/<link rel="stylesheet"[^>]*>/, () => `<style>${style}</style>`)
          .replace(
            /<script type="module"[^>]* src="[^"]+"><\/script>/,
            () => `<script type="module">${script}</script>`
          );
        if (!page.includes(script) || !page.includes(style)) {
          this.error('Could not embed standalone assets.');
        }
        html.source = withPolicy(page, digest(script), digest(style), 'data:');
        delete bundle[chunks[0].fileName];
        delete bundle[styles[0].fileName];
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  const download = mode === 'browser';
  return {
    plugins: [
      wasm(),
      download && standalone(),
      mode === 'pages' && {
        name: 'pages-policy',
        transformIndexHtml: html => withPolicy(html),
      },
    ],
    build: {
      target: 'esnext',
      license: { fileName: 'licenses.md' },
      ...(download && { assetsInlineLimit: () => true, cssCodeSplit: false, modulePreload: false }),
      rolldownOptions: {
        output: download ? { codeSplitting: false } : {},
      },
    },
    optimizeDeps: { exclude: ['@daviroo/iroh-web'] },
  };
});
