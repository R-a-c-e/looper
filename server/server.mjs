// Looper server: serves the built app and stores the project on disk.
// No dependencies; Node built-ins only.
import { createServer } from 'node:http';
import { readFile, writeFile, rename, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join, extname, normalize } from 'node:path';

const PORT = Number(process.env.PORT ?? 8095);
const DATA_DIR = process.env.DATA_DIR ?? '/data';
const STATIC_DIR = process.env.STATIC_DIR ?? new URL('../dist', import.meta.url).pathname;
const PROJECT_FILE = join(DATA_DIR, 'project.json');
const BACKUP_DIR = join(DATA_DIR, 'backups');
const BACKUP_INTERVAL_MS = 10 * 60 * 1000; // at most one snapshot every 10 minutes
const BACKUPS_TO_KEEP = 100;
const MAX_BODY_BYTES = 10 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

await mkdir(BACKUP_DIR, { recursive: true });

const send = (res, status, body, type = 'application/json; charset=utf-8', extra = {}) => {
  res.writeHead(status, { 'Content-Type': type, ...extra });
  res.end(body);
};

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Project too large'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function snapshotIfDue() {
  const names = (await readdir(BACKUP_DIR)).filter((name) => name.endsWith('.json')).sort();
  const latest = names.at(-1);
  if (latest && Date.now() - (await stat(join(BACKUP_DIR, latest))).mtimeMs < BACKUP_INTERVAL_MS) return;
  try {
    const current = await readFile(PROJECT_FILE);
    await writeFile(join(BACKUP_DIR, `project-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), current);
    names.push('new');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const old of names.slice(0, Math.max(0, names.length - BACKUPS_TO_KEEP))) await rm(join(BACKUP_DIR, old));
}

async function handleApi(req, res) {
  if (req.method === 'GET') {
    try {
      return send(res, 200, await readFile(PROJECT_FILE), undefined, { 'Cache-Control': 'no-store' });
    } catch (error) {
      if (error.code === 'ENOENT') return send(res, 404, '{"error":"No project saved yet"}');
      throw error;
    }
  }
  if (req.method === 'PUT') {
    const body = await readBody(req);
    let project;
    try { project = JSON.parse(body); } catch { return send(res, 400, '{"error":"Invalid JSON"}'); }
    if (project?.formatVersion !== 1 || typeof project.id !== 'string') return send(res, 400, '{"error":"Not a Looper project"}');
    await snapshotIfDue();
    const temp = `${PROJECT_FILE}.tmp`;
    await writeFile(temp, JSON.stringify(project, null, 2));
    await rename(temp, PROJECT_FILE); // atomic replace, so a crash never leaves a half-written file
    return send(res, 200, '{"ok":true}');
  }
  return send(res, 405, '{"error":"Method not allowed"}', undefined, { Allow: 'GET, PUT' });
}

async function handleStatic(req, res) {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  const candidate = join(STATIC_DIR, path);
  const file = candidate.startsWith(STATIC_DIR) && extname(candidate) ? candidate : join(STATIC_DIR, 'index.html');
  try {
    const cache = file.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    return send(res, 200, await readFile(file), MIME[extname(file)] ?? 'application/octet-stream', { 'Cache-Control': cache });
  } catch {
    return send(res, 404, 'Not found', 'text/plain');
  }
}

createServer(async (req, res) => {
  try {
    if (req.url === '/api/project' || req.url?.startsWith('/api/project?')) return await handleApi(req, res);
    if (req.url === '/healthz') return send(res, 200, 'ok', 'text/plain');
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', 'text/plain');
    return await handleStatic(req, res);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) send(res, error.status ?? 500, JSON.stringify({ error: error.message }));
  }
}).listen(PORT, () => console.log(`Looper listening on :${PORT}, data in ${DATA_DIR}`));
