// ADEZ BOT HUB — built by Arnold Adez
// Bots are built and run on this server (sandboxed), no Heroku. Data lives in Postgres (DATABASE_URL).
require('dotenv').config();
const express = require('express'), crypto = require('crypto'), bcrypt = require('bcryptjs'), jwt = require('jsonwebtoken');
const { db, save, init, close, mode } = require('./db');
const runner = require('./runner');
const { JWT_SECRET, PAYSTACK_SECRET, BASE_URL = '', PORT = 3000, COIN_PRICE = 10, CURRENCY = 'KES', GITHUB_TOKEN } = process.env;
const MAX_PER_USER = Number(process.env.MAX_BOTS_PER_USER || 5);
if (!JWT_SECRET) { console.error('Set JWT_SECRET'); process.exit(1); }

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '200kb', verify: (req, _, buf) => (req.raw = buf) }));
app.get('/health', (_, res) => res.status(200).type('text/plain').send('OK'));
app.use(express.static('public'));

const uid = () => crypto.randomUUID();
const wrap = f => (req, res) => Promise.resolve().then(() => f(req, res)).catch(e => res.status(400).json({ error: e.message }));
const isAdmin = u => u.role === 'admin' || u.role === 'superadmin';
const auth = level => (req, res, next) => { // level: 0 any user, 1 admin, 2 super admin
  try {
    const { id } = jwt.verify((req.headers.authorization || '').slice(7), JWT_SECRET);
    const u = db.users.find(x => x.id === id);
    if (!u || u.blocked || (level === 1 && !isAdmin(u)) || (level === 2 && u.role !== 'superadmin')) throw 0;
    req.user = u; next();
  } catch { res.status(401).json({ error: 'Unauthorized' }); }
};
const token = u => jwt.sign({ id: u.id }, JWT_SECRET, { expiresIn: '7d' });
const pub = u => ({ id: u.id, name: u.name, email: u.email, role: u.role, coins: u.coins });
const okUrl = s => !s || /^https?:\/\//i.test(s);

// very small login/register rate limit (per IP)
const hits = new Map();
const limit = (req, res, next) => {
  const k = req.ip, t = Date.now(), a = (hits.get(k) || []).filter(x => t - x < 15 * 60000);
  if (a.length >= 30) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  a.push(t); hits.set(k, a); next();
};
setInterval(() => { const t = Date.now(); for (const [k, a] of hits) if (!a.some(x => t - x < 15 * 60000)) hits.delete(k); }, 600000).unref();

/* ---------- Auth ---------- */
app.post('/api/auth/register', limit, wrap(async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || (password || '').length < 6) throw new Error('Name, email and 6+ char password required');
  const e = String(email).toLowerCase().trim(), hash = await bcrypt.hash(String(password), 10);
  // no await between the checks and the push, so two people can never both become the first account
  if (db.users.some(x => x.email === e)) throw new Error('Email already registered');
  const first = db.users.length === 0;
  const u = { id: uid(), name: String(name).slice(0, 80), email: e, hash, role: first ? 'superadmin' : 'user', coins: 0, createdAt: Date.now() };
  db.users.push(u); save();
  res.json({ token: token(u) });
}));
app.post('/api/auth/login', limit, wrap(async (req, res) => {
  const u = db.users.find(x => x.email === String(req.body.email || '').toLowerCase().trim());
  if (!u || u.blocked || !(await bcrypt.compare(String(req.body.password || ''), u.hash))) throw new Error('Invalid email or password');
  res.json({ token: token(u) });
}));
app.get('/api/me', auth(0), (req, res) => res.json(pub(req.user)));
app.get('/api/config', (_, res) => res.json({ price: +COIN_PRICE, currency: CURRENCY, setup: db.users.length === 0 }));
app.get('/api/health', (_, res) => res.json({ ok: true, persistentDb: mode() !== 'json' }));

/* ---------- Bots (the list hides repo + pair link from normal users) ---------- */
const strip = b => ({ id: b.id, name: b.name, desc: b.desc, pic: b.pic, cost: b.cost });
app.get('/api/bots', auth(0), (req, res) =>
  res.json([...db.bots].sort((a, b) => b.createdAt - a.createdAt).map(b => (isAdmin(req.user) ? b : strip(b)))));

const botFields = b => {
  if (!b.name || !b.repo || !(+b.cost >= 0)) throw new Error('Name, repo and cost required');
  if (!/github\.com\/[^/]+\/[^/]+/.test(b.repo)) throw new Error('Repo must be a GitHub URL');
  if (!okUrl(b.pic) || !okUrl(b.pairLink)) throw new Error('URLs must start with http(s)://');
  const startCmd = String(b.startCmd || '').trim().slice(0, 200);
  return { name: String(b.name).slice(0, 80), desc: String(b.desc || '').slice(0, 500), repo: String(b.repo).trim().replace(/\.git$/, '').replace(/\/$/, ''),
    branch: String(b.branch || 'main').trim(), pic: b.pic || '', cost: Math.floor(+b.cost), pairLink: b.pairLink || '', startCmd };
};
app.post('/api/admin/bots', auth(1), wrap((req, res) => {
  const b = { id: uid(), createdAt: Date.now(), ...botFields(req.body) };
  db.bots.push(b); save(); res.json(b);
}));
app.put('/api/admin/bots/:id', auth(1), wrap((req, res) => {
  const b = db.bots.find(x => x.id === req.params.id); if (!b) throw new Error('Bot not found');
  Object.assign(b, botFields(req.body)); save(); res.json(b);
}));
app.delete('/api/admin/bots/:id', auth(1), wrap((req, res) => {
  db.bots = db.bots.filter(x => x.id !== req.params.id); save(); res.json({ ok: 1 });
}));

/* ---------- Admin: users, coins, roles, all deployments ---------- */
app.get('/api/admin/users', auth(1), (req, res) => res.json(db.users.map(({ hash, ...u }) => u)));
app.post('/api/admin/users/:id/coins', auth(1), wrap((req, res) => {
  const n = Math.trunc(+req.body.amount); if (!n) throw new Error('Enter a non-zero amount');
  const u = db.users.find(x => x.id === req.params.id); if (!u) throw new Error('User not found');
  if (u.coins + n < 0) throw new Error('User only has ' + u.coins + ' coins');
  u.coins += n; save(); res.json(pub(u));
}));
app.post('/api/admin/users/:id/role', auth(2), wrap((req, res) => { // super admin only
  const u = db.users.find(x => x.id === req.params.id); if (!u) throw new Error('User not found');
  if (u.role === 'superadmin') throw new Error('The super admin cannot be changed');
  if (!['admin', 'user'].includes(req.body.role)) throw new Error('Role must be admin or user');
  u.role = req.body.role; save(); res.json(pub(u));
}));
app.post('/api/admin/users/:id/block', auth(2), wrap((req, res) => {
  const u = db.users.find(x => x.id === req.params.id); if (!u) throw new Error('User not found');
  if (u.role === 'superadmin') throw new Error('The super admin cannot be blocked');
  u.blocked = !!req.body.blocked; save();
  if (u.blocked) for (const d of db.deployments.filter(x => x.userId === u.id)) runner.stop(d);
  res.json({ ok: 1 });
}));

/* ---------- Read env keys the bot needs from its GitHub repo ---------- */
async function fetchEnv(bot) {
  const slug = bot.repo.match(/github\.com\/([^/]+\/[^/]+)/)[1];
  const headers = GITHUB_TOKEN ? { Authorization: 'Bearer ' + GITHUB_TOKEN } : {};
  for (const f of ['app.json', '.env.example', '.env.sample', 'sample.env']) {
    const r = await fetch(`https://raw.githubusercontent.com/${slug}/${bot.branch}/${f}`, { headers }).catch(() => null);
    if (!r || !r.ok) continue;
    const t = await r.text();
    if (f === 'app.json') {
      try {
        return Object.entries(JSON.parse(t).env || {}).map(([key, v]) =>
          typeof v === 'string' ? { key, desc: '', value: v, required: true }
            : { key, desc: v.description || '', value: v.value || '', required: v.required !== false });
      } catch { continue; }
    }
    let desc = ''; const out = [];
    for (const line of t.split(/\r?\n/)) {
      const l = line.trim();
      if (l.startsWith('#')) { desc = l.replace(/^#+\s*/, ''); continue; }
      const m = l.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (m) { out.push({ key: m[1], desc, value: m[2].replace(/\s+#.*$/, '').replace(/^["']|["']$/g, ''), required: false }); desc = ''; }
    }
    return out;
  }
  return [];
}
app.get('/api/bots/:id/env', auth(0), wrap(async (req, res) => {
  const bot = db.bots.find(x => x.id === req.params.id); if (!bot) throw new Error('Bot not found');
  res.json(await fetchEnv(bot));
}));

/* ---------- Deployments (coins are charged, refunded if the first build fails) ---------- */
const view = d => ({ id: d.id, botName: d.botName, appName: d.appName, pairLink: d.pairLink, status: d.status, error: d.error,
  restarts: d.restarts || 0, startedAt: d.startedAt || null, createdAt: d.createdAt, running: runner.isRunning(d.id) });
const mine = (req, id) => {
  const d = db.deployments.find(x => x.id === id);
  if (!d || (d.userId !== req.user.id && !isAdmin(req.user))) throw new Error('Deployment not found');
  return d;
};
runner.onFail = dep => { // refund once, only if the bot never ran
  if (dep.refunded || dep.everLive) return;
  const u = db.users.find(x => x.id === dep.userId);
  if (u) { u.coins += dep.cost; dep.refunded = true; save(); }
};

app.post('/api/deploy', auth(0), wrap((req, res) => {
  const bot = db.bots.find(x => x.id === req.body.botId); if (!bot) throw new Error('Bot not found');
  const u = req.user;
  if (db.deployments.filter(d => d.userId === u.id).length >= MAX_PER_USER) throw new Error(`You can have at most ${MAX_PER_USER} bots. Delete one first.`);
  if (u.coins < bot.cost) throw new Error('Not enough coins — buy more first');
  const env = {};
  for (const [k, v] of Object.entries(req.body.env || {})) if (/^[A-Za-z0-9_]{1,100}$/.test(k)) env[k] = String(v).slice(0, 4000);
  u.coins -= bot.cost; // synchronous: cannot be double-spent
  const dep = { id: uid(), userId: u.id, botId: bot.id, botName: bot.name, repo: bot.repo.match(/github\.com\/([^/]+\/[^/]+)/)[1], branch: bot.branch,
    startCmd: bot.startCmd || '', pairLink: bot.pairLink, cost: bot.cost, env: runner.encrypt(JSON.stringify(env)), status: 'queued',
    desired: 'running', createdAt: Date.now(), appName: 'adez-' + bot.name.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16) + '-' + crypto.randomBytes(2).toString('hex') };
  db.deployments.push(dep); save(); runner.enqueue(dep);
  res.json(view(dep));
}));
app.get('/api/deployments', auth(0), (req, res) =>
  res.json(db.deployments.filter(d => d.userId === req.user.id).sort((a, b) => b.createdAt - a.createdAt).map(view)));
app.get('/api/deployments/:id/logs', auth(0), wrap((req, res) => { const d = mine(req, req.params.id); res.json({ status: d.status, lines: runner.getLogs(d).slice(-400) }); }));
app.post('/api/deployments/:id/stop', auth(0), wrap((req, res) => { runner.stop(mine(req, req.params.id)); res.json({ ok: 1 }); }));
app.post('/api/deployments/:id/start', auth(0), wrap((req, res) => { runner.start(mine(req, req.params.id)); res.json({ ok: 1 }); }));
app.post('/api/deployments/:id/redeploy', auth(0), wrap((req, res) => { const d = mine(req, req.params.id); d.dir = null; runner.stop(d); runner.enqueue(d); res.json({ ok: 1 }); }));
app.delete('/api/deployments/:id', auth(0), wrap((req, res) => {
  const d = mine(req, req.params.id); runner.remove(d); db.deployments = db.deployments.filter(x => x !== d); save(); res.json({ ok: 1 });
}));
app.get('/api/admin/deployments', auth(1), (req, res) =>
  res.json(db.deployments.map(d => ({ ...view(d), owner: (db.users.find(u => u.id === d.userId) || {}).email }))));

/* ---------- Paystack ---------- */
const PS = () => ({ Authorization: 'Bearer ' + PAYSTACK_SECRET, 'Content-Type': 'application/json' });
app.post('/api/pay/init', auth(0), wrap(async (req, res) => {
  if (!PAYSTACK_SECRET) throw new Error('Payments are not configured');
  const coins = Math.floor(+req.body.coins);
  if (!(coins >= 1) || coins > 100000) throw new Error('Enter at least 1 coin');
  const amount = coins * COIN_PRICE;
  const r = await fetch('https://api.paystack.co/transaction/initialize', { method: 'POST', headers: PS(),
    body: JSON.stringify({ email: req.user.email, amount: Math.round(amount * 100), currency: CURRENCY, callback_url: BASE_URL + '/' }) }).then(r => r.json());
  if (!r.status) throw new Error(r.message);
  db.payments.push({ id: uid(), userId: req.user.id, ref: r.data.reference, coins, amount, status: 'pending', createdAt: Date.now() }); save();
  res.json({ url: r.data.authorization_url });
}));
async function settle(ref) {
  const p = db.payments.find(x => x.ref === ref && x.status === 'pending');
  if (!p) return;
  p.status = 'processing'; // synchronous claim: a payment is credited only once
  try {
    const v = await fetch('https://api.paystack.co/transaction/verify/' + encodeURIComponent(ref), { headers: PS() }).then(r => r.json());
    if (v.data && v.data.status === 'success' && v.data.amount === Math.round(p.amount * 100) && v.data.currency === CURRENCY) {
      const u = db.users.find(x => x.id === p.userId); if (u) u.coins += p.coins;
      p.status = 'success';
    } else p.status = 'failed';
  } catch { p.status = 'pending'; }
  save();
}
app.get('/api/pay/verify', auth(0), wrap(async (req, res) => {
  const ref = String(req.query.reference || '');
  const p = db.payments.find(x => x.ref === ref);
  if (p && p.userId === req.user.id) await settle(ref);
  res.json({ ok: 1 });
}));
app.post('/api/pay/webhook', (req, res) => {
  const sig = crypto.createHmac('sha512', PAYSTACK_SECRET || '').update(req.raw || '').digest('hex');
  if (!PAYSTACK_SECRET || sig !== req.headers['x-paystack-signature']) return res.sendStatus(401);
  if (req.body.event === 'charge.success') settle(req.body.data.reference);
  res.sendStatus(200);
});

/* ---------- start ---------- */
(async () => {
  const m = await init();
  if (m === 'json') console.warn('WARNING: no DATABASE_URL — using a local file. On Render this is wiped on every deploy (the first-account super admin would reset too). Add a Postgres DATABASE_URL.');
  runner.boot();
  const server = app.listen(PORT, () => console.log(`ADEZ BOT HUB on :${PORT} (database: ${m})`));
  const down = async () => { server.close(); runner.shutdown(); await close().catch(() => {}); process.exit(0); };
  process.on('SIGTERM', down); process.on('SIGINT', down);
})().catch(e => { console.error('Startup failed:', e); process.exit(1); });
