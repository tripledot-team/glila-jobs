// tickets@ inbox: stores incoming mail (from the Cloudflare Email Worker), sends and schedules mail through Resend.
// Messages and files live in their own Postgres tables (or in data/mail/ when there is no database).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FOLDERS = ['inbox', 'sent', 'scheduled', 'drafts', 'trash'];
const API = (process.env.RESEND_API_BASE || 'https://api.resend.com').replace(/\/$/, '');
const MAX_TOTAL = 30 * 1024 * 1024;   // per outgoing email, before base64 (Resend allows 40 MB after encoding)

module.exports = function makeMail({ PG, dataDir, from, signature }) {
  const newId = () => crypto.randomBytes(10).toString('base64url');
  const DIR = path.join(dataDir, 'mail'), FDIR = path.join(DIR, 'files'), MFILE = path.join(DIR, 'messages.json');
  let local = null;   // { [id]: msg } when there is no database

  async function init() {
    if (PG) {
      await PG.query(`CREATE TABLE IF NOT EXISTS mail_messages (id text PRIMARY KEY, folder text NOT NULL, ts timestamptz NOT NULL, data jsonb NOT NULL)`);
      await PG.query(`CREATE INDEX IF NOT EXISTS mail_messages_folder_ts ON mail_messages (folder, ts DESC)`);
      await PG.query(`CREATE TABLE IF NOT EXISTS mail_files (id text PRIMARY KEY, msg_id text, name text, type text, size int, cid text, data bytea NOT NULL)`);
      await PG.query(`CREATE INDEX IF NOT EXISTS mail_files_msg ON mail_files (msg_id)`);
    } else {
      fs.mkdirSync(FDIR, { recursive: true });
      try { local = JSON.parse(fs.readFileSync(MFILE, 'utf8')); } catch (_) { local = {}; }
    }
  }
  const saveLocal = () => { const t = MFILE + '.tmp'; fs.writeFileSync(t, JSON.stringify(local)); fs.renameSync(t, MFILE); };

  /* ---------- storage ---------- */
  async function put(m) {
    m.fromText = m.from ? `${m.from.name || ''} ${m.from.address || ''}` : '';
    m.toText = [...(m.to || []), ...(m.cc || [])].map(a => `${a.name || ''} ${a.address || ''}`).join(' ');
    m.snippet = String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    if (PG) await PG.query(`INSERT INTO mail_messages (id, folder, ts, data) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO UPDATE SET folder = $2, ts = $3, data = $4`, [m.id, m.folder, new Date(m.ts), m]);
    else { local[m.id] = m; saveLocal(); }
    return m;
  }
  async function get(id) {
    if (PG) { const r = await PG.query('SELECT data FROM mail_messages WHERE id = $1', [id]); return r.rows[0] ? r.rows[0].data : null; }
    return local[id] || null;
  }
  async function removeMsg(id) {
    if (PG) { await PG.query('DELETE FROM mail_files WHERE msg_id = $1', [id]); await PG.query('DELETE FROM mail_messages WHERE id = $1', [id]); return; }
    const m = local[id]; if (m) (m.attachments || []).forEach(a => { for (const f of [a.id, a.id + '.json']) try { fs.unlinkSync(path.join(FDIR, f)); } catch (_) { } });
    delete local[id]; saveLocal();
  }
  async function putFile({ msgId, name, type, cid, buf }) {
    const id = newId();
    if (PG) await PG.query('INSERT INTO mail_files (id, msg_id, name, type, size, cid, data) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, msgId, name, type, buf.length, cid || null, buf]);
    else { fs.writeFileSync(path.join(FDIR, id), buf); fs.writeFileSync(path.join(FDIR, id + '.json'), JSON.stringify({ msg_id: msgId, name, type, size: buf.length, cid: cid || null })); }
    return { id, name, type, size: buf.length, cid: cid || null };
  }
  async function getFile(id) {
    if (PG) { const r = await PG.query('SELECT id, msg_id, name, type, size, data FROM mail_files WHERE id = $1', [id]); return r.rows[0] || null; }
    if (!/^[\w-]+$/.test(id)) return null;
    try { const meta = JSON.parse(fs.readFileSync(path.join(FDIR, id + '.json'), 'utf8')); return { id, ...meta, data: fs.readFileSync(path.join(FDIR, id)) }; } catch (_) { return null; }
  }
  async function linkFile(fileId, msgId) {   // a copied file (forward, draft) belongs to its new message
    if (PG) await PG.query('UPDATE mail_files SET msg_id = $2 WHERE id = $1', [fileId, msgId]);
  }

  // scheduled mail whose time has passed is shown as sent
  async function settleScheduled() {
    const t = Date.now();
    if (PG) {
      const r = await PG.query(`SELECT data FROM mail_messages WHERE folder = 'scheduled' AND (data->>'scheduledAt')::timestamptz <= now()`);
      for (const { data: m } of r.rows) { if (m.localQueue) continue; m.folder = 'sent'; m.ts = Date.parse(m.scheduledAt); await put(m); }
    } else for (const m of Object.values(local)) if (m.folder === 'scheduled' && !m.localQueue && Date.parse(m.scheduledAt) <= t) { m.folder = 'sent'; m.ts = Date.parse(m.scheduledAt); await put(m); }
  }

  async function list({ folder = 'inbox', q = '', limit = 50, offset = 0 }) {
    await settleScheduled();
    const like = q ? '%' + q.replace(/[%_\\]/g, s => '\\' + s) + '%' : '';
    const strip = m => { const { html, text, ...rest } = m; return rest; };
    if (PG) {
      const where = folder === 'starred' ? `(data->>'starred') = 'true' AND folder <> 'trash'` : folder === 'unread' ? `folder = 'inbox' AND (data->>'read') IS DISTINCT FROM 'true'` : `folder = $1`;
      const params = folder === 'starred' || folder === 'unread' ? [] : [folder];
      let sql = `SELECT data - 'html' - 'text' AS data FROM mail_messages WHERE ${where}`;
      if (like) { params.push(like); const p = '$' + params.length; sql += ` AND (data->>'subject' ILIKE ${p} OR data->>'fromText' ILIKE ${p} OR data->>'toText' ILIKE ${p} OR data->>'text' ILIKE ${p})`; }
      const cnt = await PG.query(sql.replace("SELECT data - 'html' - 'text' AS data", 'SELECT count(*)::int AS n'), params);
      params.push(limit, offset);
      const r = await PG.query(sql + ` ORDER BY ts DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
      return { total: cnt.rows[0].n, items: r.rows.map(x => x.data) };
    }
    let all = Object.values(local).filter(m => folder === 'starred' ? m.starred && m.folder !== 'trash' : folder === 'unread' ? m.folder === 'inbox' && !m.read : m.folder === folder);
    if (q) { const s = q.toLowerCase(); all = all.filter(m => [m.subject, m.fromText, m.toText, m.text].some(v => String(v || '').toLowerCase().includes(s))); }
    all.sort((a, b) => b.ts - a.ts);
    return { total: all.length, items: all.slice(offset, offset + limit).map(strip) };
  }
  async function counts() {
    await settleScheduled();
    if (PG) {
      const r = await PG.query(`SELECT folder, count(*)::int AS n, count(*) FILTER (WHERE (data->>'read') IS DISTINCT FROM 'true')::int AS unread FROM mail_messages GROUP BY folder`);
      const out = {}; r.rows.forEach(x => out[x.folder] = { n: x.n, unread: x.unread }); return out;
    }
    const out = {}; Object.values(local).forEach(m => { const o = out[m.folder] = out[m.folder] || { n: 0, unread: 0 }; o.n++; if (!m.read) o.unread++; }); return out;
  }

  /* ---------- incoming ---------- */
  const addr = a => (a && a.value ? a.value : []).map(x => ({ name: x.name || '', address: (x.address || '').toLowerCase() })).filter(x => x.address);
  async function receive(raw, envelope = {}) {
    const { simpleParser } = require('mailparser');
    const p = await simpleParser(raw, { skipImageLinks: true });
    const id = newId();
    const m = {
      id, folder: 'inbox', ts: (p.date && +p.date) || Date.now(), receivedAt: Date.now(),
      from: addr(p.from)[0] || { name: '', address: envelope.from || '' }, to: addr(p.to), cc: addr(p.cc),
      replyTo: addr(p.replyTo)[0] || null, subject: p.subject || '(no subject)',
      text: p.text || htmlToText(p.html || ''), html: p.html || (p.textAsHtml || ''), messageId: p.messageId || null,
      inReplyTo: p.inReplyTo || null, references: Array.isArray(p.references) ? p.references : p.references ? [p.references] : [],
      read: false, starred: false, attachments: [], size: raw.length,
    };
    if (m.ts > Date.now() + 864e5) m.ts = Date.now();
    for (const a of p.attachments || []) {
      const f = await putFile({ msgId: id, name: a.filename || (a.contentId ? 'image' : 'attachment'), type: a.contentType || 'application/octet-stream', cid: a.contentId ? a.contentId.replace(/[<>]/g, '') : null, buf: a.content });
      f.inline = !!(a.related || (a.contentDisposition === 'inline' && a.contentId));
      m.attachments.push(f);
    }
    // inline pictures: point cid: links at our own file address
    if (m.html) m.attachments.filter(a => a.cid).forEach(a => { m.html = m.html.split('cid:' + a.cid).join('/api/mail/file/' + a.id + '?inline=1'); });
    return put(m);
  }

  /* ---------- outgoing ---------- */
  const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]{2,}$/;
  function parseList(v) {
    const parts = Array.isArray(v) ? v : String(v || '').split(/[,;\n]/);
    const out = [];
    for (let s of parts) {
      s = String(s).trim(); if (!s) continue;
      const mm = s.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
      const a = mm ? { name: mm[1].trim(), address: mm[2].trim().toLowerCase() } : { name: '', address: s.toLowerCase() };
      if (!EMAIL_RE.test(a.address)) throw new Error(`"${s}" is not a valid email address.`);
      out.push(a);
    }
    return out;
  }
  const fmt = a => a.name ? `${a.name.replace(/["<>]/g, '')} <${a.address}>` : a.address;
  const htmlToText = h => String(h || '').replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h\d|tr)>/gi, '\n').replace(/<li[^>]*>/gi, '• ').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\n{3,}/g, '\n\n').trim();
  // keep the editor's html safe: drop scripts, event handlers and javascript: links
  const cleanHtml = h => String(h || '').replace(/<(script|style|iframe|object|embed)[\s\S]*?<\/\1>/gi, '').replace(/<(script|iframe|object|embed)[^>]*>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '').replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1="#"');

  // body: { to, cc, bcc, subject, html, attachments: [{ name, type, content(base64) } | { fileId }], scheduledAt, replyTo (msg id), draftId, draft }
  async function compose(body) {
    const to = parseList(body.to), cc = parseList(body.cc), bcc = parseList(body.bcc);
    const id = body.draftId && (await get(body.draftId)) ? body.draftId : newId();
    const old = body.draftId ? await get(body.draftId) : null;
    const html = cleanHtml(body.html), text = htmlToText(html);
    const m = {
      id, folder: 'drafts', ts: Date.now(), from: from.parsed, to, cc, bcc,
      subject: String(body.subject || '').slice(0, 300), html, text, read: true, starred: !!(old && old.starred), attachments: [],
      inReplyTo: null, references: [], replyOf: body.replyOf || null,
    };
    if (body.replyOf) {
      const o = await get(body.replyOf);
      if (o && o.messageId) { m.inReplyTo = o.messageId; m.references = [...(o.references || []), o.messageId].slice(-30); }
    }
    let total = 0;
    const keep = new Set();
    for (const a of body.attachments || []) {
      if (a.fileId) {
        const f = await getFile(a.fileId); if (!f) continue;
        if (old && (old.attachments || []).some(x => x.id === a.fileId)) { m.attachments.push(old.attachments.find(x => x.id === a.fileId)); keep.add(a.fileId); total += f.size; continue; }
        const c = await putFile({ msgId: id, name: f.name, type: f.type, buf: f.data }); m.attachments.push(c); total += c.size; continue;
      }
      const buf = Buffer.from(String(a.content || ''), 'base64'); if (!buf.length) continue;
      total += buf.length;
      m.attachments.push(await putFile({ msgId: id, name: String(a.name || 'file').slice(0, 180), type: String(a.type || 'application/octet-stream').slice(0, 120), buf }));
    }
    if (old) for (const a of old.attachments || []) if (!keep.has(a.id)) { if (PG) await PG.query('DELETE FROM mail_files WHERE id = $1', [a.id]); else for (const f of [a.id, a.id + '.json']) try { fs.unlinkSync(path.join(FDIR, f)); } catch (_) { } }
    if (total > MAX_TOTAL) throw new Error('The attachments are too big. Keep them under 30 MB in total.');
    if (body.draft) { m.folder = 'drafts'; return put(m); }
    if (!to.length) throw new Error('Add at least one address in the To field.');
    if (!m.subject.trim()) throw new Error('Add a subject.');

    let when = null;
    if (body.scheduledAt) {
      when = new Date(body.scheduledAt);
      if (isNaN(when)) throw new Error('That send time is not a valid date.');
      if (when < Date.now() + 60e3) when = null;   // a time in the past or the next minute: send now
      else if (when > Date.now() + 30 * 864e5) throw new Error('Mail can be scheduled up to 30 days ahead.');
    }
    const payload = await toResend(m, when);
    const r = await resend(payload);
    if (!r.ok && when && /attach/i.test(r.error || '')) {   // fall back to our own timer if scheduled mail cannot carry files
      m.folder = 'scheduled'; m.scheduledAt = when.toISOString(); m.localQueue = true; m.ts = +when; return put(m);
    }
    if (!r.ok) { m.folder = 'drafts'; m.error = r.error || 'unknown error'; await put(m); throw Object.assign(new Error('Could not send: ' + m.error + ' The email is kept in Drafts.'), { draftId: m.id }); }
    delete m.error;
    m.resendId = r.id;
    if (when) { m.folder = 'scheduled'; m.scheduledAt = when.toISOString(); m.ts = +when; }
    else { m.folder = 'sent'; m.ts = Date.now(); }
    return put(m);
  }
  async function toResend(m, when) {
    const files = [];
    for (const a of m.attachments) { const f = await getFile(a.id); if (f) files.push({ filename: a.name, content: Buffer.from(f.data).toString('base64'), content_type: a.type }); }
    const sig = signature ? `<br><br><div style="color:#666;font-size:13px">${signature}</div>` : '';
    const p = {
      from: from.raw, to: m.to.map(fmt), subject: m.subject,
      html: `<div style="font:15px/1.55 Arial,sans-serif;color:#1d1712">${m.html || ''}${sig}</div>`,
      text: m.text + (signature ? '\n\n' + htmlToText(signature) : ''),
    };
    if (m.cc.length) p.cc = m.cc.map(fmt);
    if (m.bcc.length) p.bcc = m.bcc.map(fmt);
    if (files.length) p.attachments = files;
    if (when) p.scheduled_at = when.toISOString();
    if (m.inReplyTo) p.headers = { 'In-Reply-To': m.inReplyTo, References: m.references.join(' ') };
    return p;
  }
  async function resend(payload) {
    const key = process.env.RESEND_API_KEY;
    if (!key) return { ok: false, error: 'RESEND_API_KEY is not set on the server.' };
    try {
      const r = await fetch(API + '/emails', { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      const j = await r.json().catch(() => ({}));
      return r.ok ? { ok: true, id: j.id } : { ok: false, error: j.message || ('HTTP ' + r.status) };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  async function cancelScheduled(id) {
    const m = await get(id); if (!m || m.folder !== 'scheduled') throw new Error('That email is not waiting to be sent.');
    if (!m.localQueue) {
      const r = await fetch(`${API}/emails/${encodeURIComponent(m.resendId)}/cancel`, { method: 'POST', headers: { authorization: 'Bearer ' + process.env.RESEND_API_KEY } });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error('Could not cancel: ' + (j.message || 'it may already have been sent.')); }
    }
    delete m.resendId; delete m.scheduledAt; delete m.localQueue; m.folder = 'drafts'; m.ts = Date.now();
    return put(m);
  }
  // mail that Resend would not schedule with files is sent by this timer (needs the server awake)
  async function runQueue() {
    const due = [];
    if (PG) { const r = await PG.query(`SELECT data FROM mail_messages WHERE folder = 'scheduled' AND (data->>'localQueue') = 'true' AND (data->>'scheduledAt')::timestamptz <= now()`); r.rows.forEach(x => due.push(x.data)); }
    else Object.values(local).forEach(m => { if (m.folder === 'scheduled' && m.localQueue && Date.parse(m.scheduledAt) <= Date.now()) due.push(m); });
    for (const m of due) {
      const r = await resend(await toResend(m, null));
      if (r.ok) { m.resendId = r.id; delete m.localQueue; m.folder = 'sent'; m.ts = Date.now(); }
      else { m.error = r.error; m.folder = 'drafts'; delete m.localQueue; }
      await put(m);
    }
  }

  return { FOLDERS, init, put, get, removeMsg, getFile, list, counts, receive, compose, cancelScheduled, runQueue, parseList, linkFile };
};
