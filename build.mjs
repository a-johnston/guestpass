import { copyFile, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
await rm('dist', { recursive: true, force: true });

await build({
  entryPoints: {
    'js/main': 'js/main.js',
    'js/web-search-worker': 'js/web-search-worker.js',
    'css/app': 'css/app.css',
  },
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  minify: true,
  splitting: true, // Highlight.js stays in a lazy chunk.
  chunkNames: 'js/[name]-[hash]', // Keep import.meta.url-relative assets next to the app code.
});

// The screenshot bridge fetches this classic script as text to run inside the sandboxed frame.
await copyFile('node_modules/html-to-image/dist/html-to-image.js', 'dist/js/html-to-image.js');
await Promise.all(['index.html', 'CNAME', '.nojekyll', 'LICENSE'].map((file) => copyFile(file, `dist/${file}`)));

await mkdir('dist/licenses');
await Promise.all([
  ['marked/LICENSE', 'marked.txt'],
  ['dompurify/LICENSE', 'dompurify-apache.txt'],
  ['dompurify/LICENSE-MPL', 'dompurify-mpl.txt'],
  ['@highlightjs/cdn-assets/LICENSE', 'highlight.js.txt'],
  ['html-to-image/LICENSE', 'html-to-image.txt'],
].map(([source, dest]) => copyFile(`node_modules/${source}`, `dist/licenses/${dest}`)));
