// Runs bots on THIS server (no Heroku). Clone from GitHub -> npm install -> start, inside the sandbox.
// Keeps logs, restarts crashed bots, and rebuilds everything after a server restart.
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, save, DATA } = require('./db');
const { spawnJob, prepareDir } = require('./sandbox');

const WORK = path.join(DATA, 'work');
fs.mkdirSync(WORK, { recursive: true });
const CONCURRENCY = Number(process.env.BUILD_CONCURRENCY || 2);
const MEM_MB = Number(process.env.BOT_MEMORY_MB || 384);
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const now = () => Date.now();

/* ---- encryption of the env values users type in (session ids, tokens...) ---- */
const KEY = crypto.createHash('sha256').update(process.env.ENCRYPTION_KEY || process.env.JWT_SECRET || 'dev-only-key').digest();
function encrypt(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}
function decrypt(b64) {
  try {
    const b = Buffer.from(b64, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch { return null; }
}
const readEnv = dep => { try { return JSON.parse(decrypt(dep.env) || '{}'); } catch { return {}; } };

/* ---- logs ---- */
const logBufs = new Map();
const mask = s => String(s).replace(/(x-access-token:)[^@\s]+@/g, '$1***@');
function log(id, text) {
  const arr = logBufs.get(id) || [];
  for (let l of String(text).split(/\r?\n/)) { if (l) arr.push(mask(l).slice(0, 2000)); }
  while (arr.length > 1500) arr.shift();
  logBufs.set(id, arr);
}
const getLogs = dep => { const m = logBufs.get(dep.id); return m && m.length ? m : (dep.lastLog ? dep.lastLog.split('\n') : []); };
function setStatus(dep, status) { dep.status = status; save(); }

/* ---- helpers ---- */
const rmrf = p => { try { fs.rmSync(p, { recursive: true, force: true }); } catch {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));
function killTree(child, sig = 'SIGTERM') { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} } }
function freePort() { return new Promise((ok, no) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); s.on('error', no); }); }
function buildEnv(dep, dir, runtime, port) {
  const e = { PATH: process.env.PATH, HOME: dir, CI: 'true', FORCE_COLOR: '0', npm_config_fund: 'false', npm_config_audit: 'false', npm_config_update_notifier: 'false', ...readEnv(dep) };
  if (runtime) { e.NODE_ENV = 'production'; e.PORT = String(port); e.NODE_OPTIONS = `--max-old-space-size=${MEM_MB}`; }
  return e;
}
function sh(cmd, { cwd, env, id, timeoutMs }) {
  return new Promise(resolve => {
    log(id, '$ ' + cmd);
    const child = spawnJob('sh', ['-c', cmd], { cwd, env, detached: true, id });
    const t = setTimeout(() => { log(id, `✖ Timed out after ${Math.round(timeoutMs / 60000)} minutes`); killTree(child, 'SIGKILL'); }, timeoutMs);
    child.stdout.on('data', d => log(id, d)); child.stderr.on('data', d => log(id, d));
    child.on('error', e => { clearTimeout(t); log(id, 'Error: ' + e.message); resolve(1); });
    child.on('close', code => { clearTimeout(t); resolve(code === null ? 1 : code); });
  });
}
function gitClone(dep, dest) {
  return new Promise(resolve => {
    const plain = dep.repoUrl || `https://github.com/${dep.repo}.git`;
    const url = GITHUB_TOKEN && /^https:\/\/github\.com\//.test(plain) ? plain.replace('https://', `https://x-access-token:${GITHUB_TOKEN}@`) : plain;
    const args = ['clone', '--depth', '1'];
    if (dep.branch) args.push('--branch', dep.branch);
    args.push(url, dest);
    log(dep.id, `$ git clone --depth 1 ${dep.branch ? '--branch ' + dep.branch + ' ' : ''}${plain}`);
    const c = spawnJob('git', args, { cwd: path.dirname(dest), env: { GIT_TERMINAL_PROMPT: '0', HOME: '/tmp' }, detached: false, id: dep.id });
    c.stdout.on('data', d => log(dep.id, d)); c.stderr.on('data', d => log(dep.id, d));
    c.on('error', e => { log(dep.id, 'Error: ' + e.message); resolve(1); });
    c.on('close', code => resolve(code === null ? 1 : code));
  });
}

/* ---- running bots ---- */
const procs = new Map(), crashTimes = new Map();
const isRunning = id => procs.has(id);
function stopBot(id) {
  const c = procs.get(id);
  if (!c) return;
  c._stopped = true; killTree(c);
  setTimeout(() => killTree(c, 'SIGKILL'), 5000);
  procs.delete(id);
}
async function startBot(dep) {
  stopBot(dep.id);
  const port = await freePort();
  const child = spawnJob('sh', ['-c', dep.startCmd], { cwd: dep.dir, env: buildEnv(dep, dep.dir, true, port), detached: true, id: dep.id });
  child._started = now();
  procs.set(dep.id, child);
  dep.startedAt = child._started;
  log(dep.id, `$ ${dep.startCmd}`);
  child.stdout.on('data', d => log(dep.id, d)); child.stderr.on('data', d => log(dep.id, d));
  child.on('error', e => log(dep.id, 'Error: ' + e.message));
  child.on('close', code => {
    if (procs.get(dep.id) === child) procs.delete(dep.id);
    if (child._stopped) return;
    log(dep.id, `Process exited (code ${code})`);
    dep.restarts = (dep.restarts || 0) + 1; save();
    // crash-loop guard: more than 5 exits in 10 minutes -> give up
    const t = (crashTimes.get(dep.id) || []).filter(x => now() - x < 600000); t.push(now()); crashTimes.set(dep.id, t);
    if (dep.desired !== 'running' || !['live', 'crashed'].includes(dep.status)) return;
    if (t.length > 5) { log(dep.id, '✖ Crashing repeatedly. Stopped. Check the logs, fix the settings and press Start.'); return setStatus(dep, 'crashed'); }
    setStatus(dep, 'crashed');
    log(dep.id, 'Restarting in 5 seconds…');
    setTimeout(() => {
      if (procs.has(dep.id) || dep.desired !== 'running' || !db.deployments.includes(dep)) return;
      startBot(dep).then(() => setStatus(dep, 'live')).catch(e => { log(dep.id, '✖ ' + e.message); setStatus(dep, 'crashed'); });
    }, 5000);
  });
  await sleep(3000);
  if (procs.get(dep.id) !== child) throw new Error('The bot exited right after starting. Check the logs.');
}

/* ---- deploy queue ---- */
const queue = [], inFlight = new Set(); let running = 0;
function pump() {
  while (running < CONCURRENCY && queue.length) {
    const job = queue.shift(); running++;
    job().catch(e => console.error('deploy crashed', e)).finally(() => { running--; inFlight.delete(job.pid); pump(); });
  }
}
function enqueue(dep) {
  if (inFlight.has(dep.id)) return false;
  inFlight.add(dep.id); dep.desired = 'running'; setStatus(dep, 'queued');
  const job = () => runDeploy(dep); job.pid = dep.id; queue.push(job); pump();
  return true;
}
function detect(dir, dep) {
  let pkg; try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { throw new Error('No package.json found in the repository root. Only Node.js bots are supported.'); }
  const sc = pkg.scripts || {};
  return {
    installCmd: 'npm install --no-audit --no-fund',
    buildCmd: sc.build ? 'npm run build' : '',
    startCmd: dep.startCmd || (sc.start ? 'npm start' : 'node ' + (pkg.main || 'index.js'))
  };
}
async function runDeploy(dep) {
  const id = dep.id;
  const dir = path.join(WORK, id, 'd' + now());
  prepareDir(path.dirname(dir));
  logBufs.set(id, []); dep.error = null; setStatus(dep, 'building');
  log(id, `▲ Deploying ${dep.botName} (${dep.branch || 'default branch'})`);
  try {
    if (await gitClone(dep, dir) !== 0) throw new Error('Could not clone the bot repository. Tell the admin to check the repo URL/branch.');
    rmrf(path.join(dir, '.git'));
    const cfg = detect(dir, dep), env = buildEnv(dep, dir, false);
    if (await sh(cfg.installCmd, { cwd: dir, env, id, timeoutMs: 15 * 60000 }) !== 0) throw new Error('npm install failed.');
    if (cfg.buildCmd && await sh(cfg.buildCmd, { cwd: dir, env, id, timeoutMs: 15 * 60000 }) !== 0) throw new Error('The build command failed.');
    const old = dep.dir; dep.dir = dir; dep.startCmd = cfg.startCmd;
    await startBot(dep);
    if (old && old !== dir) rmrf(old);
    dep.everLive = true; crashTimes.delete(id); log(id, '✔ Bot is running');
    setStatus(dep, 'live');
  } catch (e) {
    log(id, '✖ ' + e.message); dep.error = e.message; setStatus(dep, 'failed');
    if (dep.dir !== dir) rmrf(dir);
    try { if (module.exports.onFail) module.exports.onFail(dep); } catch (x) { console.error(x); }
  } finally { dep.lastLog = (logBufs.get(id) || []).slice(-400).join('\n').slice(-40000); save(); }
}

/* ---- controls used by the server ---- */
function stop(dep) { dep.desired = 'stopped'; stopBot(dep.id); log(dep.id, 'Stopped.'); setStatus(dep, 'stopped'); }
function start(dep) {
  dep.desired = 'running'; crashTimes.delete(dep.id);
  if (procs.has(dep.id) || ['queued', 'building'].includes(dep.status)) return;
  if (dep.dir && fs.existsSync(dep.dir)) {
    setStatus(dep, 'building');
    startBot(dep).then(() => { dep.everLive = true; setStatus(dep, 'live'); }).catch(e => { log(dep.id, '✖ ' + e.message); dep.error = e.message; setStatus(dep, 'failed'); });
  } else enqueue(dep);
}
function remove(dep) {
  dep.desired = 'stopped'; stopBot(dep.id); logBufs.delete(dep.id);
  setTimeout(() => rmrf(path.join(WORK, dep.id)), 3000);
}
function boot() { // Render wipes local files on restart, so every bot is rebuilt from GitHub
  for (const dep of db.deployments) {
    if (dep.desired === 'stopped') continue;
    dep.dir = null; enqueue(dep);
  }
}
function shutdown() { for (const id of [...procs.keys()]) stopBot(id); }

module.exports = { encrypt, decrypt, enqueue, stop, start, remove, boot, shutdown, getLogs, isRunning, onFail: null };
