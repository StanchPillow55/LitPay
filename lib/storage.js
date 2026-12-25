// Object store on the local filesystem, laid out like the planned bucket:
//   uploads/{sessionId}/...   outputs/{sessionId}/...
// Keys are what the database stores, so an S3 driver can replace this file.
const fs = require('fs');
const path = require('path');

const PREFIXES = ['uploads', 'outputs'];
const root = () => path.resolve(process.env.OBJECT_STORE_DIR || './storage');

function resolveKey(key) {
  const full = path.resolve(root(), key);
  if (!full.startsWith(root() + path.sep)) throw new Error(`Invalid object key: ${key}`);
  return full;
}

function init() {
  for (const prefix of PREFIXES) fs.mkdirSync(path.join(root(), prefix), { recursive: true });
}

function sessionDir(prefix, sessionId) {
  const dir = resolveKey(`${prefix}/${sessionId}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function put(key, body) {
  const full = resolveKey(key);
  await fs.promises.mkdir(path.dirname(full), { recursive: true });
  await fs.promises.writeFile(full, body);
  return key;
}

const get = (key) => fs.promises.readFile(resolveKey(key));

async function list(prefix = '') {
  const base = prefix ? resolveKey(prefix) : root();
  const entries = await fs.promises
    .readdir(base, { recursive: true, withFileTypes: true })
    .catch((err) => { if (err.code === 'ENOENT') return []; throw err; });
  return Promise.all(entries.filter((e) => e.isFile()).map(async (e) => {
    const full = path.join(e.parentPath || e.path, e.name);
    const stat = await fs.promises.stat(full);
    return {
      key: path.relative(root(), full).split(path.sep).join('/'),
      size: stat.size,
      modifiedAt: stat.mtime
    };
  }));
}

const remove = (key) => fs.promises.rm(resolveKey(key), { force: true });

async function removeSession(sessionId) {
  let removed = 0;
  for (const prefix of PREFIXES) {
    removed += (await list(`${prefix}/${sessionId}`)).length;
    await fs.promises.rm(resolveKey(`${prefix}/${sessionId}`), { recursive: true, force: true });
  }
  return removed;
}

/** Objects at least `days` old. This only reads; the caller decides what to do. */
async function findExpired(days = 90, now = Date.now()) {
  const cutoff = now - days * 24 * 60 * 60 * 1000;
  return (await list()).filter((o) => o.modifiedAt.getTime() <= cutoff);
}

module.exports = { init, sessionDir, put, get, list, remove, removeSession, findExpired, root };
