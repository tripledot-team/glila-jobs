// Eye for an Eye — ticket server
// Serves the website, keeps accounts and orders, takes payment with Stripe Checkout,
// and gives the organiser a printable list of everyone who bought.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// --- load .env (no extra dependency) ---
try {
  fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/).forEach(line => {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  });
} catch (_) { }

const express = require('express');
const CFG = require('./config');
const Pricing = require('./pricing');

const PORT = +process.env.PORT || 3000;
// The site's public address. Set BASE_URL (e.g. https://tickets.tripledot.team); if it's missing,
// the server learns it from the first real visitor's address instead of falling back to localhost.
let BASE_URL = (process.env.BASE_URL || '').trim().replace(/\/$/, '');
if (/localhost|127\.0\.0\.1/.test(BASE_URL) && process.env.RENDER) BASE_URL = '';
const fromReq = req => `${(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0]}://${req.get('x-forwarded-host') || req.get('host')}`;
const ENV_BASE = !!BASE_URL;
const baseOf = req => ENV_BASE ? BASE_URL : fromReq(req);   // where this visitor came from
const site = () => BASE_URL || `http://localhost:${PORT}`;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
// Use a restricted key (rk_...) if you can; a secret key (sk_...) also works. Test keys first, live keys only when going live.
const STRIPE_KEY = process.env.STRIPE_API_KEY || process.env.STRIPE_SECRET_KEY || '';
const Stripe = require('stripe');
const stripe = STRIPE_KEY ? new Stripe(STRIPE_KEY, { apiVersion: '2026-11-18.endive', appInfo: { name: 'eye-for-an-eye-tickets', url: 'https://tripledot.team' } }) : null;
const INTEGRATION_ID = 'eye-for-an-eye-tickets-' + (process.env.STRIPE_INTEGRATION_SUFFIX || 'kslvjrsm');
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const PUBLISHABLE_KEY = process.env.STRIPE_PUBLISHABLE_KEY || '';   // pk_... (safe to show in the browser)
if (!process.env.SESSION_SECRET) console.warn('! SESSION_SECRET not set: QR codes and carts change when the server restarts. Set it before selling.');
if (stripe && !PUBLISHABLE_KEY) console.warn('! STRIPE_PUBLISHABLE_KEY not set: the payment page cannot load.');
if (!stripe) console.warn('! STRIPE_API_KEY not set: running in DEMO mode (orders are marked paid without payment).');
if (!ADMIN_PASSWORD) console.warn('! ADMIN_PASSWORD not set: the admin list is disabled.');

/* ================= tiny JSON database ================= */
const DB_FILE = path.join(__dirname, 'data', 'db.json');
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
let db = { users: [], orders: [], carts: [] };
// With DATABASE_URL (e.g. Render's free Postgres) everything is kept in the database, so a restart loses nothing.
// Without it, a local file data/db.json is used.
const PG = process.env.DATABASE_URL ? new (require('pg').Pool)({ connectionString: process.env.DATABASE_URL, ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false } }) : null;
let pgChain = Promise.resolve(), pgDirty = false;
function save() {
  if (!PG) { const tmp = DB_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db, null, 2)); fs.renameSync(tmp, DB_FILE); return; }
  if (pgDirty) return; pgDirty = true;   // several changes in one moment are written together, in order
  pgChain = pgChain.then(async () => { pgDirty = false; await PG.query('UPDATE app_state SET data = $1, updated_at = now() WHERE id = 1', [JSON.stringify(db)]); })
    .catch(e => console.error('! Database write failed:', e.message));
}
async function loadDb() {
  if (PG) {
    await PG.query('CREATE TABLE IF NOT EXISTS app_state (id int PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz DEFAULT now())');
    await PG.query("INSERT INTO app_state (id, data) VALUES (1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING");
    const r = await PG.query('SELECT data FROM app_state WHERE id = 1');
    db = Object.assign({ users: [], orders: [], carts: [] }, r.rows[0].data);
    console.log('Using the Postgres database.');
  } else { try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (_) { } }
  db.users = db.users || []; db.orders = db.orders || []; db.carts = db.carts || [];
}
const id = (n = 12) => crypto.randomBytes(n).toString('base64url');
const code = () => 'EFE-' + crypto.randomBytes(4).toString('hex').toUpperCase();

const Tickets = require('./tickets')({ CFG, base: site, SECRET: SESSION_SECRET });
const cleanEmail = e => String(e || '').trim().toLowerCase().slice(0, 120);
const okToken = (o, t) => o && o.token && typeof t === 'string' && t.length === o.token.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(o.token));

/* ================= helpers ================= */
const now = () => Date.now();
function expireHolds() {
  let changed = false;
  db.orders.forEach(o => { if (o.status === 'pending' && now() > o.holdUntil) { o.status = 'expired'; changed = true; } });
  const before = db.carts.length; db.carts = db.carts.filter(c => c.seats.length && now() < c.until); if (db.carts.length !== before) changed = true;
  if (changed) save();
}
// seats nobody else can take: paid, being paid for, or sitting in someone else's cart
function takenSeats(exceptCartId) {
  expireHolds();
  const set = new Set();
  db.orders.forEach(o => { if (o.status === 'paid' || o.status === 'pending') o.seats.forEach(s => set.add(s)); });
  db.carts.forEach(c => { if (c.id !== exceptCartId) c.seats.forEach(s => set.add(s)); });
  return set;
}
function cartId(req, res) {
  let cid = unsign(cookies(req).efe_cart);
  if (!cid) { cid = id(); res.append('Set-Cookie', `efe_cart=${encodeURIComponent(sign(cid))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 7}${baseOf(req).startsWith('https') ? '; Secure' : ''}`); }
  return cid;
}
function getCart(cid) { expireHolds(); return db.carts.find(c => c.id === cid) || null; }
const cartView = c => ({ seats: c ? c.seats : [], couples: c ? (c.couples || []) : [], boxes: c ? (c.boxes || {}) : {}, until: c ? c.until : null, now: now() });
const cartOrder = c => ({ seats: c.seats, couples: c.couples || [], boxes: c.boxes || {} });
// the seats that leave together with this one (a whole family box, or both seats of a couple ticket)
function groupIds(c, id) { const s = Pricing.byId(id); if (!s) return [id]; if (s.kind === 'box') return Pricing.boxSeats(s.box); const p = (c.couples || []).find(x => x.includes(id)); return p ? p.slice() : [id]; }
function sign(v) { return v + '.' + crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('base64url'); }
function unsign(s) { if (!s) return null; const i = s.lastIndexOf('.'); const v = s.slice(0, i); return sign(v) === s ? v : null; }
function cookies(req) { return Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map(c => { const i = c.indexOf('='); return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))]; })); }
function requireAdmin(req, res, next) {
  const key = req.get('x-admin-key') || req.query.key || '';
  if (!ADMIN_PASSWORD || key.length !== ADMIN_PASSWORD.length || !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(ADMIN_PASSWORD))) return res.status(401).json({ error: 'Wrong admin password.' });
  next();
}
function orderView(o) {
  return { id: o.id, token: o.token, code: o.code, status: o.status, name: o.name, email: o.email, seats: o.seats, total: o.total, createdAt: o.createdAt, paidAt: o.paidAt || null, demo: !!o.demo, test: !!o.test,
    lines: o.lines.map((l, i) => ({ ...l, ticket: Tickets.ticketNo(o, i), qr: o.status === 'paid' ? Tickets.qrPayload(Tickets.ticketNo(o, i)) : null })) };
}
function paidMatches(o, s) { return s.amount_total === Math.round(o.total * 100) && String(s.currency).toLowerCase() === String(CFG.currency).toLowerCase(); }
function markPaid(o, extra = {}) {
  if (o.status === 'paid') return;
  o.status = 'paid'; o.paidAt = new Date().toISOString(); Object.assign(o, extra); save();
  emailTickets(o);
}
async function emailTickets(o) {
  if (o.emailSent) return;
  try { const r = await Tickets.sendConfirmation(o); if (r.sent) { o.emailSent = new Date().toISOString(); delete o.emailError; save(); } else if (r.skipped) console.warn('! No email service set (BREVO_API_KEY or RESEND_API_KEY): confirmation not sent for', o.code); }
  catch (e) { o.emailError = e.message; save(); console.error('! Confirmation email failed for', o.code, e.message); }
}

/* ================= app ================= */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
// learn the public address from real visitors when BASE_URL isn't set (prefer your own domain over onrender.com)
app.use((req, res, next) => {
  if (!ENV_BASE) { const b = fromReq(req); if (!/localhost|127\.0\.0\.1/.test(b) && (!BASE_URL || (/onrender\.com/.test(BASE_URL) && !/onrender\.com/.test(b)))) BASE_URL = b; }
  next();
});

// Stripe webhook needs the raw body, so it comes before express.json()
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  if (!stripe || !WEBHOOK_SECRET) return res.status(400).send('Webhook not configured');
  let event;
  try { event = stripe.webhooks.constructEvent(req.body, req.get('stripe-signature'), WEBHOOK_SECRET); }
  catch (e) { return res.status(400).send('Bad signature'); }
  const s = event.data.object;
  const o = db.orders.find(x => x.id === (s.metadata && s.metadata.orderId));
  if (o) {
    if (event.type === 'checkout.session.completed' && s.payment_status === 'paid') { if (paidMatches(o, s)) markPaid(o, { paymentIntent: s.payment_intent }); else { o.status = 'check'; o.note = `Paid ${s.amount_total / 100} ${s.currency}, expected ${o.total}`; save(); console.error('! Amount mismatch on order', o.code); } }
    if (event.type === 'checkout.session.async_payment_succeeded' && paidMatches(o, s)) markPaid(o, { paymentIntent: s.payment_intent });
    if ((event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') && o.status === 'pending') { o.status = 'expired'; save(); }
  }
  res.json({ received: true });
});

/* ================= tickets@ inbox ================= */
const INBOUND_SECRET = process.env.INBOUND_SECRET || '';
const MAIL_FROM = process.env.EMAIL_FROM || `Eye for an Eye <${CFG.contact.email}>`;
const Mail = require('./mail')({ PG, dataDir: path.join(__dirname, 'data'), from: { raw: MAIL_FROM, parsed: (() => { const m = MAIL_FROM.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>/); return m ? { name: m[1].trim(), address: m[2].trim() } : { name: '', address: MAIL_FROM.trim() }; })() },
  signature: process.env.EMAIL_SIGNATURE || `Eye for an Eye · Jerusalem tickets<br>Kings Kosher Films × tripledot team<br><a href="https://tickets.tripledot.team">tickets.tripledot.team</a> · WhatsApp ${CFG.contact.whatsappLabel}` });
const okSecret = s => !!INBOUND_SECRET && typeof s === 'string' && s.length === INBOUND_SECRET.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(INBOUND_SECRET));
// the Cloudflare Email Worker posts every email sent to tickets@ here, as raw MIME
app.post('/api/inbound', express.raw({ type: () => true, limit: '30mb' }), async (req, res) => {
  if (!okSecret(req.get('x-inbound-secret'))) return res.status(401).send('no');
  try { const m = await Mail.receive(req.body, { from: req.get('x-mail-from') || '' }); console.log('Mail received:', m.subject); res.json({ ok: true, id: m.id }); }
  catch (e) { console.error('! Could not store incoming mail:', e.message); res.status(500).send('error'); }
});
const jsonSmall = express.json({ limit: '50kb' }), jsonMail = express.json({ limit: '45mb' });
app.use((req, res, next) => (req.path === '/api/mail/send' || req.path === '/api/mail/draft' ? jsonMail : jsonSmall)(req, res, next));
const mailErr = (res, e) => res.status(400).json({ error: e.message || 'Something went wrong.', draftId: e.draftId || undefined });
app.get('/api/mail/counts', requireAdmin, async (req, res) => { try { res.json({ counts: await Mail.counts(), inbound: !!INBOUND_SECRET, sending: !!process.env.RESEND_API_KEY, address: CFG.contact.email }); } catch (e) { mailErr(res, e); } });
app.get('/api/mail/list', requireAdmin, async (req, res) => {
  try { res.json(await Mail.list({ folder: String(req.query.folder || 'inbox'), q: String(req.query.q || '').slice(0, 100), limit: Math.min(100, +req.query.limit || 50), offset: Math.max(0, +req.query.offset || 0) })); } catch (e) { mailErr(res, e); }
});
app.get('/api/mail/msg/:id', requireAdmin, async (req, res) => {
  try { const m = await Mail.get(req.params.id); if (!m) return res.status(404).json({ error: 'That email is gone.' });
    if (!m.read) { m.read = true; await Mail.put(m); } res.json(m); } catch (e) { mailErr(res, e); }
});
app.post('/api/mail/msg/:id', requireAdmin, async (req, res) => {   // { read, starred, move: folder }
  try {
    const m = await Mail.get(req.params.id); if (!m) return res.status(404).json({ error: 'That email is gone.' });
    const b = req.body || {};
    if ('read' in b) m.read = !!b.read;
    if ('starred' in b) m.starred = !!b.starred;
    if (b.move === 'trash' && m.folder !== 'trash') { if (m.folder === 'scheduled') return res.status(400).json({ error: 'Cancel the scheduled send first.' }); m.prevFolder = m.folder; m.folder = 'trash'; }
    else if (b.move === 'restore' && m.folder === 'trash') { m.folder = m.prevFolder || 'inbox'; delete m.prevFolder; }
    await Mail.put(m); res.json({ ok: true });
  } catch (e) { mailErr(res, e); }
});
app.delete('/api/mail/msg/:id', requireAdmin, async (req, res) => {
  try { const m = await Mail.get(req.params.id); if (m && m.folder !== 'trash' && m.folder !== 'drafts') return res.status(400).json({ error: 'Move it to the bin first.' }); await Mail.removeMsg(req.params.id); res.json({ ok: true }); } catch (e) { mailErr(res, e); }
});
app.post('/api/mail/empty-trash', requireAdmin, async (req, res) => {
  try { let n = 0; for (;;) { const { items } = await Mail.list({ folder: 'trash', limit: 100 }); if (!items.length) break; for (const m of items) { await Mail.removeMsg(m.id); n++; } } res.json({ ok: true, removed: n }); } catch (e) { mailErr(res, e); }
});
app.post('/api/mail/send', requireAdmin, async (req, res) => { try { const m = await Mail.compose(req.body || {}); res.json({ ok: true, id: m.id, folder: m.folder, scheduledAt: m.scheduledAt || null }); } catch (e) { mailErr(res, e); } });
app.post('/api/mail/draft', requireAdmin, async (req, res) => { try { const m = await Mail.compose({ ...(req.body || {}), draft: true }); res.json({ ok: true, id: m.id }); } catch (e) { mailErr(res, e); } });
app.post('/api/mail/cancel/:id', requireAdmin, async (req, res) => { try { const m = await Mail.cancelScheduled(req.params.id); res.json({ ok: true, id: m.id }); } catch (e) { mailErr(res, e); } });
app.get('/api/mail/file/:id', async (req, res) => {
  // inline pictures inside an email load without the key; they are only reachable by their random id
  const inline = req.query.inline === '1';
  if (!inline) { let ok = false; requireAdmin(req, { status: () => ({ json: () => { } }) }, () => { ok = true; }); if (!ok) return res.status(401).send('Wrong admin password.'); }
  try {
    const f = await Mail.getFile(req.params.id); if (!f) return res.status(404).send('Not found');
    const safeType = inline && !/^image\/(png|jpe?g|gif|webp)$/i.test(f.type) ? 'application/octet-stream' : f.type;
    res.setHeader('Content-Type', safeType || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Content-Disposition', `${inline || req.query.view === '1' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name || 'file')}`);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(Buffer.from(f.data));
  } catch (e) { res.status(500).send('error'); }
});
setInterval(() => Mail.runQueue().catch(e => console.error('! Mail queue:', e.message)), 30e3);

app.get('/api/config', (req, res) => {
  const { currency, checkoutMinutes, ...pub } = CFG;   // nothing secret in config.js
  res.json({ ...pub, stripe: !!stripe });
});
app.get('/api/seats', (req, res) => { const cid = cartId(req, res); res.json({ taken: [...takenSeats(cid)], cart: cartView(getCart(cid)) }); });

// --- cart: a seat is held for 15 minutes from the moment it goes in ---
app.get('/api/cart', (req, res) => res.json(cartView(getCart(cartId(req, res)))));
app.post('/api/cart/add', (req, res) => {
  const cid = cartId(req, res); const b = req.body || {};
  let want, couple = null, box = null, extra = 0;
  if (b.box) { box = String(b.box); want = Pricing.boxSeats(box); extra = +b.extra || 0; if (!want.length) return res.status(400).json({ error: 'That family box does not exist.' }); }
  else if (b.couple) { couple = (b.couple || []).map(String); want = couple; }
  else { want = [...new Set((b.seats || []).map(String))]; if (want.some(id => Pricing.byId(id) && Pricing.byId(id).kind === 'box')) return res.status(400).json({ error: 'Family boxes are sold as a whole box only.' }); }
  if (!want.length || !want.every(s => Pricing.isValidSeat(s))) return res.status(400).json({ error: 'That seat does not exist.' });
  const taken = takenSeats(cid); const clash = want.filter(s => taken.has(s));
  if (clash.length) return res.status(409).json({ error: `${clash.join(', ')} ${clash.length > 1 ? 'are' : 'is'} no longer available.`, taken: clash, ...cartView(getCart(cid)) });
  const c0 = getCart(cid);
  const next = { seats: [...new Set([...(c0 ? c0.seats : []), ...want])], couples: [...(c0 ? c0.couples || [] : []), ...(couple ? [couple] : [])], boxes: { ...(c0 ? c0.boxes || {} : {}), ...(box ? { [box]: extra } : {}) } };
  const v = Pricing.validate(next, CFG);
  if (!v.ok) return res.status(400).json({ error: v.error, ...cartView(c0) });
  let c = c0; if (!c) { c = { id: cid, seats: [], couples: [], boxes: {}, until: now() + CFG.cartMinutes * 60e3 }; db.carts.push(c); }
  Object.assign(c, next); save(); res.json(cartView(c));
});
app.post('/api/cart/remove', (req, res) => {
  const cid = cartId(req, res); const c = getCart(cid);
  if (c) {
    const rm = new Set(); (req.body.seats || []).map(String).forEach(id => groupIds(c, id).forEach(x => rm.add(x)));
    c.seats = c.seats.filter(s => !rm.has(s));
    c.couples = (c.couples || []).filter(p => !p.some(x => rm.has(x)));
    c.boxes = Object.fromEntries(Object.entries(c.boxes || {}).filter(([b]) => !Pricing.boxSeats(b).some(x => rm.has(x))));
    if (!c.seats.length) db.carts = db.carts.filter(x => x !== c); save();
  }
  res.json(cartView(getCart(cid)));
});
app.post('/api/cart/clear', (req, res) => { const cid = cartId(req, res); db.carts = db.carts.filter(x => x.id !== cid); save(); res.json(cartView(null)); });

// --- checkout ---
app.post('/api/checkout', async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 80), email = cleanEmail(req.body.email), phone = String(req.body.phone || '').trim().slice(0, 30);
  if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || phone.replace(/\D/g, '').length < 7) return res.status(400).json({ error: 'Fill in your full name, a valid email and your phone number.' });
  const cid = cartId(req, res); const c = getCart(cid);
  if (!c || !c.seats.length) return res.status(410).json({ error: 'Your 15 minutes ran out and the seats were released. Pick your seats again.', expired: true });
  const seats = c.seats.slice();
  const v = Pricing.validate(cartOrder(c), CFG);
  if (!v.ok) return res.status(400).json({ error: v.error });
  const lines = v.lines;
  // the order takes over the hold from the cart and keeps it while the customer pays on Stripe
  const o = { couples: c.couples || [], boxes: c.boxes || {}, id: id(), token: id(18), code: code(), cartId: cid, name, email, phone, seats, lines, total: lines.reduce((a, l) => a + l.price, 0), status: 'pending', createdAt: new Date().toISOString(), holdUntil: now() + CFG.checkoutMinutes * 60e3 + 60e3 };
  db.orders.push(o); db.carts = db.carts.filter(x => x.id !== cid); save();

  if (!stripe) { markPaid(o, { demo: true }); return res.json({ url: `/tickets.html?order=${o.id}&t=${o.token}`, demo: true }); }
  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: email,
      client_reference_id: o.id,
      metadata: { orderId: o.id, code: o.code },
      payment_intent_data: { metadata: { orderId: o.id, code: o.code }, description: `${CFG.event.title} tickets ${o.code}` },
      line_items: lines.map(l => ({ quantity: 1, price_data: { currency: CFG.currency, unit_amount: Math.round(l.price * 100), product_data: { name: `${CFG.event.title}: ${l.label}`, description: `${l.zone}. ${CFG.event.venue}. ${CFG.event.dateLabel}.` } } })),
      expires_at: Math.floor((now() + CFG.checkoutMinutes * 60e3) / 1000),
      ui_mode: 'elements',   // our own payment page (pay.html) with Stripe's secure card fields inside
      return_url: `${baseOf(req)}/tickets.html?order=${o.id}&t=${o.token}&session_id={CHECKOUT_SESSION_ID}`,
      integration_identifier: INTEGRATION_ID,
    }, { idempotencyKey: 'checkout-' + o.id });
    o.stripeSession = session.id; o.clientSecret = session.client_secret; save();
    res.json({ url: `/pay.html?order=${o.id}&t=${o.token}` });
  } catch (e) {
    o.status = 'failed';
    db.carts = db.carts.filter(x => x.id !== cid); db.carts.push({ id: cid, seats, couples: c.couples || [], boxes: c.boxes || {}, until: c.until });   // keep the seats in their cart
    save();
    console.error('Stripe error:', e.message);
    res.status(502).json({ error: 'Payment could not be started. Please try again in a minute.' });
  }
});

// confirm on return from Stripe (backup for the webhook)
async function refresh(o) {
  if (stripe && o.status === 'pending' && o.stripeSession) {
    try { const s = await stripe.checkout.sessions.retrieve(o.stripeSession); if (s.payment_status === 'paid' && paidMatches(o, s)) markPaid(o, { paymentIntent: s.payment_intent }); else if (s.status === 'expired') { o.status = 'expired'; save(); } } catch (_) { }
  }
}
// ₪5 test payment for the organiser: tests the real payment flow (live key, payment page, webhook) without a seat.
// Use it from the admin page while signed in on the site, then refund it in the Stripe Dashboard.
app.post('/api/admin/test-payment', requireAdmin, async (req, res) => {
  if (!stripe) return res.status(400).json({ error: 'Stripe is not connected.' });
  const email = cleanEmail(req.body.email), name = String(req.body.name || 'Test').trim().slice(0, 80) || 'Test';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Type the email address the test tickets should go to.' });
  const amount = Math.max(5, Math.round(+process.env.TEST_PAYMENT_AMOUNT || 5));
  const lines = [{ label: 'Test payment', row: 'TEST', num: '-', zone: 'Test, refund afterwards', full: amount, price: amount, kind: 'test' }];
  const o = { id: id(), token: id(18), code: code(), test: true, couples: [], boxes: {}, name, email, phone: '', seats: [], lines, total: amount, status: 'pending', createdAt: new Date().toISOString(), holdUntil: now() + CFG.checkoutMinutes * 60e3 + 60e3 };
  db.orders.push(o); save();
  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment', customer_email: email, client_reference_id: o.id,
      metadata: { orderId: o.id, code: o.code, test: 'yes' },
      payment_intent_data: { metadata: { orderId: o.id, code: o.code, test: 'yes' }, description: `TEST payment ${o.code}` },
      line_items: [{ quantity: 1, price_data: { currency: CFG.currency, unit_amount: amount * 100, product_data: { name: `${CFG.event.title}: test payment (refund afterwards)` } } }],
      expires_at: Math.floor((now() + CFG.checkoutMinutes * 60e3) / 1000),
      ui_mode: 'elements', return_url: `${baseOf(req)}/tickets.html?order=${o.id}&t=${o.token}&session_id={CHECKOUT_SESSION_ID}`,
      integration_identifier: INTEGRATION_ID,
    }, { idempotencyKey: 'checkout-' + o.id });
    o.stripeSession = session.id; o.clientSecret = session.client_secret; save();
    res.json({ url: `/pay.html?order=${o.id}&t=${o.token}` });
  } catch (e) { o.status = 'failed'; save(); console.error('Stripe error:', e.message); res.status(502).json({ error: 'Stripe: ' + e.message }); }
});

// what the payment page needs for one pending order of this user
app.get('/api/orders/:id/pay', async (req, res) => {
  const o = db.orders.find(x => x.id === req.params.id);
  if (!okToken(o, req.query.t)) return res.status(404).json({ error: 'This order was not found.' });
  await refresh(o);
  if (o.status === 'paid') return res.json({ paid: true, url: `/tickets.html?order=${o.id}&t=${o.token}` });
  if (o.status !== 'pending' || !o.clientSecret || o.holdUntil < now()) return res.status(410).json({ error: 'This payment ran out of time and the seats were released. Pick your seats again.' });
  res.json({ clientSecret: o.clientSecret, publishableKey: PUBLISHABLE_KEY, code: o.code, email: o.email, lines: o.lines, total: o.total, symbol: CFG.symbol, until: o.holdUntil - 60e3, now: now(), event: CFG.event });
});

// --- bookings: no accounts, a booking is opened with its private link or with booking number + email ---
app.get('/api/booking/:id', async (req, res) => {
  const o = db.orders.find(x => x.id === req.params.id);
  if (!okToken(o, req.query.t)) return res.status(404).json({ error: 'This booking was not found.' });
  await refresh(o);
  res.json({ event: CFG.event, symbol: CFG.symbol, order: orderView(o) });
});
const findTries = new Map();
app.post('/api/booking/find', async (req, res) => {
  const ip = req.ip || 'x', t = findTries.get(ip) || { n: 0, at: now() }; if (now() - t.at > 10 * 60e3) { t.n = 0; t.at = now(); } t.n++; findTries.set(ip, t);
  if (t.n > 20) return res.status(429).json({ error: 'Too many tries. Please wait a few minutes.' });
  const c = String(req.body.code || '').trim().toUpperCase().replace(/^EFE-?/, ''), email = cleanEmail(req.body.email);
  const o = db.orders.find(x => x.code === 'EFE-' + c && x.email === email && ['paid', 'pending', 'check'].includes(x.status));
  if (!o) return res.status(404).json({ error: 'No booking with this booking number and email. Check the confirmation email.' });
  await refresh(o);
  res.json({ event: CFG.event, symbol: CFG.symbol, order: orderView(o) });
});
app.get('/api/booking/:id/pdf', async (req, res) => {
  const o = db.orders.find(x => x.id === req.params.id);
  if (!okToken(o, req.query.t)) return res.status(404).send('Not found');
  if (o.status !== 'paid') return res.status(409).send('This booking is not paid yet.');
  let buf; try { buf = await Tickets.pdf(o); } catch (e) { console.error('! PDF failed', e.message); return res.status(500).send('The PDF could not be made. Please print this page instead.'); }
  res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `${req.query.view ? 'inline' : 'attachment'}; filename="eye-for-an-eye-tickets-${o.code}.pdf"`); res.send(buf);
});
app.post('/api/booking/:id/resend', async (req, res) => {
  const o = db.orders.find(x => x.id === req.params.id);
  if (!okToken(o, req.body.t) || o.status !== 'paid') return res.status(404).json({ error: 'This booking was not found.' });
  if (o.lastResend && now() - o.lastResend < 60e3) return res.status(429).json({ error: 'The email was just sent. Check your inbox and spam folder.' });
  o.lastResend = now(); o.emailSent = null; await emailTickets(o);
  if (!o.emailSent) return res.status(502).json({ error: 'The email could not be sent right now. Download the PDF instead.' });
  res.json({ ok: true });
});
// QR images (for the tickets page and the email)
app.get('/api/qr/:payload.png', async (req, res) => {
  const t = Tickets.parsePayload(req.params.payload); if (!t) return res.status(404).end();
  res.setHeader('Content-Type', 'image/png'); res.setHeader('Cache-Control', 'public, max-age=86400'); res.send(await Tickets.qrPng(t, 360));
});
// door check: anyone scanning sees if the ticket is real; staff with the admin password can let it in once
function findTicket(payload) {
  const t = Tickets.parsePayload(payload); if (!t) return null;
  const m = /^(EFE-[0-9A-F]{8})-(\d{2})$/.exec(t); if (!m) return null;
  const o = db.orders.find(x => x.code === m[1]); const i = +m[2] - 1; if (!o || !o.lines[i]) return null;
  return { o, i, t, l: o.lines[i] };
}
app.get('/api/check', (req, res) => {
  const f = findTicket(req.query.c); if (!f) return res.json({ valid: false, reason: 'This is not a real ticket.' });
  const { o, i, t, l } = f; o.entered = o.entered || {};
  if (o.status !== 'paid') return res.json({ valid: false, reason: 'This booking is not paid.' });
  res.json({ valid: true, ticket: t, seat: Tickets.seatText(l), zone: l.zone, name: o.name, code: o.code, test: !!o.test, enteredAt: o.entered[i] || null });
});
app.post('/api/check', requireAdmin, (req, res) => {
  const f = findTicket(req.body.c); if (!f || f.o.status !== 'paid') return res.status(404).json({ error: 'Not a valid ticket.' });
  const { o, i } = f; o.entered = o.entered || {};
  if (o.entered[i]) return res.status(409).json({ error: 'Already used', enteredAt: o.entered[i] });
  o.entered[i] = new Date().toISOString(); save(); res.json({ ok: true, enteredAt: o.entered[i] });
});
app.post('/api/orders/:id/cancel', (req, res) => {
  const o = db.orders.find(x => x.id === req.params.id);
  const cid = cartId(req, res);
  if (okToken(o, req.body.t) && o.status === 'pending') {
    o.status = 'cancelled';
    if (stripe && o.stripeSession) stripe.checkout.sessions.expire(o.stripeSession).catch(() => { });
    const taken = takenSeats(cid); const back = o.seats.filter(s => !taken.has(s));   // give the seats back to their cart with a fresh 15 minutes
    if (back.length === o.seats.length) { db.carts = db.carts.filter(x => x.id !== cid); db.carts.push({ id: cid, seats: back, couples: o.couples || [], boxes: o.boxes || {}, until: now() + CFG.cartMinutes * 60e3 }); }
    save();
  }
  res.json(cartView(getCart(cid)));
});

// --- admin ---
app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  for (const o of db.orders.filter(o => o.status === 'pending')) await refresh(o);
  expireHolds();
  const paid = db.orders.filter(o => o.status === 'paid');
  const attendees = [];
  paid.forEach(o => o.lines.forEach((l, i) => attendees.push({ seat: l.id, row: l.row, num: l.num, zone: l.zone, price: l.price, name: o.name, phone: o.phone, email: o.email, code: o.code, ticket: Tickets.ticketNo(o, i), entered: !!(o.entered && o.entered[i]), emailed: !!o.emailSent, orderTotal: o.total, paidAt: o.paidAt, demo: !!o.demo, test: !!o.test })));
  attendees.sort((a, b) => String(a.row).localeCompare(String(b.row), 'en', { numeric: true }) || String(a.num).localeCompare(String(b.num), 'en', { numeric: true }));
  const pending = db.orders.filter(o => o.status === 'pending').map(o => ({ code: o.code, name: o.name, phone: o.phone, seats: o.seats, total: o.total, holdUntil: o.holdUntil }));
  const byZone = {}; attendees.forEach(a => { byZone[a.zone] = byZone[a.zone] || { seats: 0, revenue: 0 }; byZone[a.zone].seats++; byZone[a.zone].revenue += a.price; });
  const inCarts = db.carts.reduce((a, c) => a + c.seats.length, 0);
  res.json({ inCarts, event: CFG.event, symbol: CFG.symbol, capacity: Pricing.seats().length, sold: attendees.length, revenue: attendees.reduce((a, x) => a + x.price, 0), orders: paid.length, byZone, attendees, pending });
});
app.get('/api/admin/export.csv', requireAdmin, (req, res) => {
  const rows = [['Row', 'Seat', 'Zone', 'Price', 'Name', 'Phone', 'Email', 'Booking', 'Ticket', 'Entered', 'Paid at']];
  db.orders.filter(o => o.status === 'paid').forEach(o => o.lines.forEach((l, i) => rows.push([l.row, l.num, l.zone, l.price, o.name, o.phone, o.email, o.code, Tickets.ticketNo(o, i), o.entered && o.entered[i] ? 'yes' : '', o.paidAt])));
  rows.splice(1, rows.length, ...rows.slice(1).sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'en', { numeric: true }) || String(a[1]).localeCompare(String(b[1]), 'en', { numeric: true })));
  const csv = '﻿' + rows.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', 'attachment; filename="eye-for-an-eye-attendees.csv"'); res.send(csv);
});

// shared pricing for the browser
app.get('/pricing.js', (req, res) => res.sendFile(path.join(__dirname, 'pricing.js')));
// pages and scripts always check for the newest version; pictures and videos can be kept a day
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], setHeaders: (res, file) => {
  res.setHeader('Cache-Control', /\.(html|js|css|json)$/.test(file) ? 'no-cache' : 'public, max-age=86400');
} }));

process.on('uncaughtException', e => console.error('! Unexpected error (server keeps running):', e.message));
process.on('unhandledRejection', e => console.error('! Unexpected error (server keeps running):', e && e.message));
loadDb().then(() => Mail.init()).then(() => app.listen(PORT, () => console.log(`Eye for an Eye tickets running on port ${PORT}${BASE_URL ? ' at ' + BASE_URL : ''}`)))
  .catch(e => { console.error('! Could not open the database:', e.message); process.exit(1); });
