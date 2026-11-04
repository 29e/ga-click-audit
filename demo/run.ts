// デモ: 同梱のデモサイトを立ち上げて監査を流す
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAudit } from '../src/audit.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'site');
const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

const server = createServer(async (req, res) => {
  const p = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (p.endsWith('/collect')) { res.writeHead(204).end(); return; }
  try {
    const file = path.join(root, path.normalize(p === '/' ? '/index.html' : p));
    if (!file.startsWith(root)) throw new Error('forbidden');
    res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' }).end(await readFile(file));
  } catch {
    res.writeHead(404).end('not found');
  }
});

await new Promise<void>((r) => server.listen(4173, '127.0.0.1', r));
try {
  await runAudit(path.join(here, 'audit.yml'), { headed: process.argv.includes('--headed') });
} finally {
  server.close();
}
