// Looper server: serves the built app, stores the project on disk, and pushes
// every saved change to open tabs over Server-Sent Events.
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
const HEARTBEAT_MS = 25 * 1000; // keeps idle SSE connections open through Cloudflare (100 s idle limit)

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

// The project lives in memory, backed by project.json. `revision` only ever grows:
// each save sets it to max(previous + 1, now in ms), so it keeps growing across restarts too.
const state = { revision: 0, project: null };
try {
  state.project = JSON.parse(await readFile(PROJECT_FILE, 'utf8'));
  state.revision = Date.now();
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

// Saves run one at a time so two PUTs can't both pass the revision check.
let lock = Promise.resolve();
const withLock = (fn) => {
  const run = lock.then(fn);
  lock = run.catch(() => {});
  return run;
};

const subscribers = new Set();
const sseMessage = (payload) => `event: project\ndata: ${JSON.stringify(payload)}\n\n`;
const broadcast = (payload) => {
  const message = sseMessage(payload);
  for (const res of subscribers) res.write(message);
};
setInterval(() => { for (const res of subscribers) res.write(': ping\n\n'); }, HEARTBEAT_MS).unref();

const send = (res, status, body, type = 'application/json; charset=utf-8', extra = {}) => {
  res.writeHead(status, { 'Content-Type': type, ...extra });
  res.end(body);
};
const sendJson = (res, status, value) => send(res, status, JSON.stringify(value), undefined, { 'Cache-Control': 'no-store' });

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

async function saveProject(req, res) {
  let body;
  try { body = JSON.parse(await readBody(req)); } catch (error) {
    if (error.status) throw error;
    return sendJson(res, 400, { error: 'Invalid JSON' });
  }
  const { baseRevision, project, clientId } = body ?? {};
  if (project?.formatVersion !== 1 || typeof project.id !== 'string') return sendJson(res, 400, { error: 'Not a Looper project' });
  if (typeof baseRevision !== 'number') return sendJson(res, 400, { error: 'baseRevision is required' });

  return withLock(async () => {
    // Someone else saved since this tab last synced: hand back the current version to merge with.
    if (baseRevision !== state.revision) return sendJson(res, 409, { revision: state.revision, project: state.project });
    await snapshotIfDue();
    const temp = `${PROJECT_FILE}.tmp`;
    await writeFile(temp, JSON.stringify(project, null, 2));
    await rename(temp, PROJECT_FILE); // atomic replace, so a crash never leaves a half-written file
    state.revision = Math.max(state.revision + 1, Date.now());
    state.project = project;
    broadcast({ revision: state.revision, project, clientId });
    return sendJson(res, 200, { revision: state.revision });
  });
}

function openEventStream(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  // Send the current state straight away so a reconnecting tab catches up on anything it missed.
  res.write('retry: 2000\n');
  res.write(sseMessage({ revision: state.revision, project: state.project }));
  subscribers.add(res);
  req.on('close', () => subscribers.delete(res));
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
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname === '/api/project') {
      if (req.method === 'GET') return sendJson(res, 200, { revision: state.revision, project: state.project });
      if (req.method === 'PUT') return await saveProject(req, res);
      return send(res, 405, '{"error":"Method not allowed"}', undefined, { Allow: 'GET, PUT' });
    }
    if (pathname === '/api/events' && req.method === 'GET') return openEventStream(req, res);
    if (pathname === '/healthz') return send(res, 200, 'ok', 'text/plain');
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', 'text/plain');
    return await handleStatic(req, res);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) sendJson(res, error.status ?? 500, { error: error.message });
  }
}).listen(PORT, () => console.log(`Looper listening on :${PORT}, data in ${DATA_DIR}`));
