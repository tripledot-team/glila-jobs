// Tickets: QR codes, PDF tickets and the confirmation email.
const crypto = require('crypto');
const path = require('path');
const QRCode = require('qrcode');
const PDFDocument = require('pdfkit');

module.exports = function makeTickets({ CFG, base, SECRET }) {
  const F = n => path.join(__dirname, 'public', 'assets', 'fonts', n);

  // every seat gets its own ticket number: EFE-1A2B3C4D-01, -02 ...
  const ticketNo = (o, i) => `${o.code}-${String(i + 1).padStart(2, '0')}`;
  const sig = t => crypto.createHmac('sha256', SECRET).update('ticket:' + t).digest('base64url').slice(0, 12);
  const qrPayload = t => `${t}.${sig(t)}`;
  const parsePayload = p => { const i = String(p || '').lastIndexOf('.'); if (i < 0) return null; const t = p.slice(0, i); return sig(t) === p.slice(i + 1) ? t : null; };
  const checkUrl = t => `${base()}/check.html?c=${encodeURIComponent(qrPayload(t))}`;
  const qrPng = (t, width = 360) => QRCode.toBuffer(checkUrl(t), { margin: 1, width, errorCorrectionLevel: 'M', color: { dark: '#1d1712', light: '#ffffff' } });
  const money = n => { n = Math.round(n * 100) / 100; return '₪' + n.toLocaleString('en-US', Number.isInteger(n) ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
  const seatText = l => l.kind === 'test' ? 'Test payment' : l.kind === 'box' || l.kind === 'extra' ? l.label : `Row ${l.row}, seat ${l.num}`;

  // ---------- PDF: one ticket per seat, two per A4 page ----------
  async function pdf(o) {
    const doc = new PDFDocument({ size: 'A4', margin: 36, info: { Title: `Eye for an Eye tickets ${o.code}`, Author: 'tripledot team' } });
    doc.registerFont('Anton', F('anton-latin-400-normal.woff'));
    doc.registerFont('Cond', F('barlow-condensed-latin-600-normal.woff'));
    doc.registerFont('Body', F('barlow-latin-400-normal.woff'));
    doc.registerFont('Num', F('dejavu-sans-condensed-bold.ttf'));   // has the ₪ sign
    const chunks = []; doc.on('data', c => chunks.push(c));
    const done = new Promise((r, j) => { doc.on('end', () => r(Buffer.concat(chunks))); doc.on('error', j); });
    const W = doc.page.width - 72, H = 336, GAP = 22, stubW = 164, IW = W - stubW, BH = Math.round(IW * 500 / 1077);
    const banner = path.join(__dirname, 'public', 'assets', 'img', 'ticket-banner.jpg');
    const hasBanner = require('fs').existsSync(banner);
    const ev = CFG.event, dateLine = ev.dateLabel.split('. ')[0], timeLine = `Doors ${ev.doors} · Film ${ev.start}`;
    for (let i = 0; i < o.lines.length; i++) {
      const l = o.lines[i], t = ticketNo(o, i);
      if (i && i % 2 === 0) doc.addPage();
      const x = 36, y = 36 + (i % 2) * (H + GAP), px = x + 22, pw = IW - 44;
      doc.roundedRect(x, y, W, H, 10).fill('#efe6d2');
      // poster banner with the official title, clipped to the ticket's rounded corner
      doc.save(); doc.roundedRect(x, y, W, H, 10).clip();
      if (hasBanner) doc.image(banner, x, y, { width: IW, height: BH });
      else { doc.rect(x, y, IW, BH).fill('#070a12'); doc.fillColor('#efe6d2').font('Anton').fontSize(34).text('EYE FOR AN EYE', x, y + BH / 2 - 22, { width: IW, align: 'center' }); }
      doc.rect(x, y + BH, IW, 4).fill('#8a1b24');
      doc.restore();
      // event details: each line placed under the one before, so nothing overlaps
      let cy = y + BH + 16;
      doc.fillColor('#7a6b5a').font('Cond').fontSize(9).text('KINGS KOSHER FILMS × TRIPLEDOT TEAM PRESENT', px, cy, { width: pw, characterSpacing: .4 }); cy = doc.y + 4;
      doc.fillColor('#1d1712').font('Cond').fontSize(13).text(dateLine, px, cy, { width: pw }); cy = doc.y + 1;
      doc.fillColor('#4d4236').font('Cond').fontSize(11).text(timeLine, px, cy, { width: pw }); cy = doc.y + 1;
      doc.text(`${ev.venue}, ${ev.address}`, px, cy, { width: pw }); cy = doc.y + 10;
      // seat boxes
      const boxes = l.kind === 'test' ? [['Ticket', 'TEST']] : l.row && l.num && !isNaN(+l.row) ? [['Row', String(l.row)], ['Seat', String(l.num)]] : [['Place', String(l.label || '')]];
      let bx = px; const bh = 46;
      boxes.forEach(([k, v]) => {
        doc.font('Anton').fontSize(22); const w = Math.max(50, doc.widthOfString(v) + 20);
        doc.lineWidth(1.3).strokeColor('#1d1712').rect(bx, cy, w, bh).stroke();
        doc.fillColor('#6b5f52').font('Cond').fontSize(8.5).text(k.toUpperCase(), bx + 7, cy + 5, { lineBreak: false });
        doc.fillColor('#1d1712').font('Anton').fontSize(22).text(v, bx + 7, cy + 14, { lineBreak: false });
        bx += w;
      });
      const sw = Math.max(70, px + pw - bx); let fs = 14; doc.font('Cond').fontSize(fs);
      while (fs > 9 && doc.widthOfString(l.zone) > sw - 14) doc.fontSize(--fs);
      doc.lineWidth(1.3).strokeColor('#1d1712').rect(bx, cy, sw, bh).stroke();
      doc.fillColor('#6b5f52').font('Cond').fontSize(8.5).text('SECTION', bx + 7, cy + 5, { lineBreak: false });
      doc.fillColor('#1d1712').font('Cond').fontSize(fs).text(l.zone, bx + 7, cy + 22, { width: sw - 12, lineBreak: false });
      cy += bh + 12;
      doc.fillColor('#1d1712').font('Num').fontSize(13).text(money(l.price), px, cy, { lineBreak: false });
      doc.fillColor('#4d4236').font('Body').fontSize(9.5).text(`${o.name}  ·  Booking ${o.code}`, px + 70, cy + 2, { width: pw - 70, align: 'right', lineBreak: false });
      // stub with QR
      const sx = x + IW;
      doc.save().dash(4, { space: 4 }).strokeColor('#9c8f7e').moveTo(sx, y + 12).lineTo(sx, y + H - 12).stroke().restore();
      doc.fillColor('#8a1b24').font('Anton').fontSize(15).text('ADMIT ONE', sx, y + 36, { width: stubW, align: 'center', characterSpacing: 1 });
      doc.roundedRect(sx + 20, y + 66, stubW - 40, stubW - 40, 6).fill('#ffffff');
      doc.image(await qrPng(t, 300), sx + 28, y + 74, { width: stubW - 56 });
      doc.fillColor('#1d1712').font('Cond').fontSize(11).text(t, sx, y + stubW + 40, { width: stubW, align: 'center' });
      doc.fillColor('#6b5f52').font('Body').fontSize(8.5).text('Registered to your name.\nNo need to print: just give\nyour name at the door.', sx + 10, doc.y + 8, { width: stubW - 20, align: 'center' });
    }
    doc.fillColor('#6b5f52').font('Body').fontSize(9).text('No food is allowed inside the auditorium. Food is sold outside during the break.  ·  tickets@tripledot.team', 36, doc.page.height - 50, { width: W, align: 'center' });
    doc.end();
    return done;
  }

  // ---------- email ----------
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function emailHtml(o, link) {
    const rows = o.lines.map((l, i) => `<tr><td style="padding:10px 0;border-bottom:1px solid #e3d9c4;font:15px Arial,sans-serif;color:#1d1712">${esc(seatText(l))}<br><span style="color:#7a6b5a;font-size:13px">${esc(l.zone)} · ticket ${ticketNo(o, i)}</span></td><td style="padding:10px 0;border-bottom:1px solid #e3d9c4;text-align:right;font:bold 15px Arial,sans-serif;color:#1d1712">${money(l.price)}</td></tr>`).join('');
    return `<!DOCTYPE html><html><body style="margin:0;background:#070a12;padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#efe6d2;border-radius:10px;overflow:hidden">
<tr><td style="background:#070a12;padding:0;line-height:0"><a href="${link}"><img src="${base()}/assets/img/email-banner.jpg" width="560" alt="Eye for an Eye" style="display:block;width:100%;max-width:560px;height:auto;border:0;background:#070a12;color:#efe6d2;font:bold 30px Impact,Arial,sans-serif;text-align:center"></a></td></tr>
<tr><td style="background:#070a12;padding:6px 28px 24px;text-align:center">
<div style="font:12px Arial,sans-serif;color:#b7a98f;letter-spacing:.08em">KINGS KOSHER FILMS × TRIPLEDOT TEAM</div>
<div style="font:bold 22px Impact,'Arial Narrow',sans-serif;color:#efe6d2;margin:14px 0 6px;letter-spacing:.02em">YOUR TICKETS ARE CONFIRMED</div>
<div style="font:14px Arial,sans-serif;color:#d8ccb4;line-height:1.55">${esc(CFG.event.dateLabel)}<br>${esc(CFG.event.venue)}, ${esc(CFG.event.address)}</div>
</td></tr>
<tr><td style="background:#8a1b24;height:5px;line-height:5px;font-size:0">&nbsp;</td></tr>
<tr><td style="padding:24px 28px 0;font:15px Arial,sans-serif;color:#1d1712;line-height:1.55">Hi ${esc(o.name.split(' ')[0])},<br>your booking is confirmed. Your booking number is <b>${o.code}</b>.</td></tr>
<tr><td style="padding:8px 28px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}
<tr><td style="padding:12px 0;font:bold 13px Arial,sans-serif;color:#4d4236;letter-spacing:.06em">TOTAL PAID</td><td style="padding:12px 0;text-align:right;font:bold 20px Arial,sans-serif;color:#1d1712">${money(o.total)}</td></tr></table></td></tr>
<tr><td style="padding:8px 28px 0;font:bold 13px Arial,sans-serif;color:#4d4236;letter-spacing:.06em">YOUR TICKETS</td></tr>
${o.lines.map((l, i) => { const t = ticketNo(o, i); return `<tr><td style="padding:10px 28px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:1px solid #e3d9c4;border-radius:8px"><tr>
<td style="padding:16px 18px;vertical-align:middle"><div style="font:bold 20px Impact,'Arial Narrow',sans-serif;color:#8a1b24;letter-spacing:.02em">${esc(seatText(l).toUpperCase())}</div><div style="font:14px Arial,sans-serif;color:#4d4236;margin-top:4px">${esc(l.zone)}</div><div style="font:13px Arial,sans-serif;color:#7a6b5a;margin-top:10px">Ticket ${t}<br>${esc(o.name)}</div></td>
<td width="150" align="center" style="padding:12px;vertical-align:middle;border-left:2px dashed #e3d9c4"><img src="${base()}/api/qr/${encodeURIComponent(qrPayload(t))}.png" width="130" height="130" alt="QR code for ticket ${t}" style="display:block;width:130px;height:130px"><div style="font:11px Arial,sans-serif;color:#7a6b5a;margin-top:4px">Personal ticket code</div></td></tr></table></td></tr>`; }).join('')}
<tr><td style="padding:14px 28px 0;font:13px Arial,sans-serif;color:#8a1b24;line-height:1.5"><b>No need to print anything.</b> At the door, just give your name. Each ticket is registered to your name and seat, so a copy will not get anyone extra in. Please don't share your tickets.</td></tr>
<tr><td style="padding:18px 28px 4px" align="center"><a href="${link}" style="display:inline-block;background:#8a1b24;color:#ffffff;text-decoration:none;font:bold 16px Arial,sans-serif;padding:14px 28px;border-radius:999px">View and download your tickets</a></td></tr>
<tr><td style="padding:14px 28px 26px;font:13px Arial,sans-serif;color:#4d4236;line-height:1.55">Your tickets are also attached as a PDF, to keep on your phone.<br><br>There is a break in the middle of the film, with food sold outside. No food is allowed inside the auditorium.<br><br>Questions? Reply to this email or write to tickets@tripledot.team.</td></tr>
</table></td></tr></table></body></html>`;
  }
  async function sendConfirmation(o) {
    const from = process.env.EMAIL_FROM || 'Eye for an Eye <tickets@tripledot.team>';
    const replyTo = process.env.EMAIL_REPLY_TO || CFG.event.contactEmail || 'tickets@tripledot.team';
    const link = `${base()}/tickets.html?order=${o.id}&t=${o.token}`;
    const subject = `Your tickets: Eye for an Eye, booking ${o.code}`;
    const html = emailHtml(o, link);
    const text = `Your booking ${o.code} is confirmed.\n\n${o.lines.map((l, i) => `${seatText(l)} (${l.zone}), ticket ${ticketNo(o, i)}: ${money(l.price)}`).join('\n')}\nTotal paid: ${money(o.total)}\n\n${CFG.event.dateLabel}\n${CFG.event.venue}, ${CFG.event.address}\n\nNo need to print anything: at the door, just give your name.\n\nYour tickets: ${link}\n\nNo food is allowed inside the auditorium. Food is sold outside during the break.`;
    const file = (await pdf(o)).toString('base64'), fileName = `eye-for-an-eye-tickets-${o.code}.pdf`;
    const m = /^(.*)<(.+)>$/.exec(from.trim()); const fromName = m ? m[1].trim() : 'Eye for an Eye', fromEmail = m ? m[2].trim() : from.trim();
    let r;
    if (process.env.BREVO_API_KEY) {
      r = await fetch('https://api.brevo.com/v3/smtp/email', { method: 'POST', headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sender: { name: fromName, email: fromEmail }, to: [{ email: o.email, name: o.name }], replyTo: { email: replyTo }, subject, htmlContent: html, textContent: text, attachment: [{ name: fileName, content: file }] }) });
    } else if (process.env.RESEND_API_KEY) {
      r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ from, to: [o.email], reply_to: replyTo, subject, html, text, attachments: [{ filename: fileName, content: file }] }) });
    } else return { skipped: true };
    if (!r.ok) throw new Error(`email ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return { sent: true };
  }

  return { ticketNo, qrPayload, parsePayload, checkUrl, qrPng, pdf, sendConfirmation, emailHtml, seatText };
};
