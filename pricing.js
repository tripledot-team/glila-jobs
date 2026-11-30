// The Pavilion seat map + price rules. Shared by the server and the website, so both always agree.
// Positions are in metres, measured from the venue's official seating plans.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Pricing = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  // --- plan → world: 1 plan unit = 0.0286 m; stage front centre = origin; audience towards +z ---
  const S = 0.0286, XC = 462, YS = 872, SAG = 0.36, HALF = 8.6, FOCAL = -16;
  const X = x => -(x - XC) * S, Z = y => (YS - y) * S;
  // [row, seats, right end, left end, plan y, split]  (seat 1 is at the right end of the plan)
  const FLOOR = [
    [1, 31, 735, 190, 838], [2, 32, 745, 172, 800], [3, 26, 715, 240, 762], [4, 27, 712, 235, 731],
    [5, 30, 730, 190, 698], [6, 31, 735, 190, 662], [7, 32, 740, 175, 628], [8, 28, 735, 205, 588],
    [9, 27, 720, 230, 548], [10, 27, 718, 230, 520], [11, 32, 765, 185, 489],
    [12, 24, 745, 195, 453, { split: 12, gapR: 540, gapL: 410 }],          // control booth in the middle
    [13, 24, 695, 270, 345], [14, 26, 712, 255, 310], [15, 27, 712, 245, 275],
    [16, 26, 712, 258, 243], [17, 27, 745, 250, 210], [18, 24, 740, 320, 178],
  ];
  // [box, plan x, plan y, seats, floor height m]   (the D rows by the stage are not sold)
  const BOXES = [
    ['A1', 770, 410, 3, 6.4], ['A2', 757, 437, 3, 6.0], ['A3', 745, 462, 3, 5.6],
    ['B1', 770, 607, 3, 5.4], ['B2', 760, 633, 3, 5.1], ['B3', 750, 660, 3, 4.8],
    ['C1', 778, 815, 2, 4.4], ['C2', 745, 860, 5, 4.1],
    ['F3', 175, 585, 3, 5.4], ['F2', 185, 612, 3, 5.1], ['F1', 198, 640, 3, 4.8],
    ['E2', 170, 790, 2, 4.4], ['E1', 180, 850, 5, 4.1],
  ];
  const rowY = r => r <= 12 ? (r - 1) * 0.17 : 3.0 + (r - 13) * 0.36;
  const rowZ = r => { const f = FLOOR.find(x => x[0] === r); return Z(f[4] - 8); };
  const rowZAt = (r, x) => rowZ(r) + SAG * (1 - Math.min(1, (x / HALF) ** 2));
  let cache = null, map = null;
  function seats() {
    if (cache) return cache;
    const out = [];
    FLOOR.forEach(([row, count, rx, lx, , split]) => {
      const y = rowY(row);
      for (let n = 1; n <= count; n++) {
        let xp, side = '';
        if (split) {
          if (n <= split.split) { xp = rx - (n - 1) * (rx - split.gapR) / (split.split - 1); side = 'R'; }
          else { const m = n - split.split, c = count - split.split; xp = split.gapL - (m - 1) * (split.gapL - lx) / (c - 1); side = 'L'; }
        } else xp = rx - (n - 1) * (rx - lx) / (count - 1);
        const x = X(xp), z = rowZAt(row, x);
        out.push({ id: row + '-' + n, kind: 'floor', row, num: n, side, section: row <= 12 ? 'men' : 'women', x, y, z, yaw: Math.atan2(x, z - FOCAL) });
      }
    });
    BOXES.forEach(([box, cx, cy, count, h]) => {
      const bx0 = X(cx), bx = bx0 + Math.sign(bx0) * 1.9, bz = Z(cy), yaw = Math.atan2(bx0, bz + 3);   // set out towards the walls so no balcony hangs over a floor seat
      for (let n = 1; n <= count; n++) {
        const o = (n - (count + 1) / 2) * 0.56;
        out.push({ id: box + '-' + n, kind: 'box', box, num: n, section: 'family', x: bx + Math.cos(yaw) * o, y: h, z: bz - Math.sin(yaw) * o, yaw, bx, bz });
      }
    });
    return (cache = out);
  }
  const byId = id => { if (!map) map = new Map(seats().map(s => [s.id, s])); return map.get(id); };
  const boxes = () => BOXES.map(([box, , , count, h]) => ({ box, count, h }));
  const boxSeats = box => seats().filter(s => s.box === box).map(s => s.id);
  const isValidSeat = id => !!byId(id);
  const r2 = n => Math.round(n * 100) / 100;
  // VIP or regular for one floor seat; returns the tier's prices plus a readable name
  function isVip(row, num, cfg) {
    const sec = row >= cfg.womenRows[0] ? 'women' : 'men';
    return ((cfg.vip && cfg.vip[sec]) || []).some(v => v.row === row && (v.from == null || (num >= v.from && num <= v.to)));
  }
  function zoneOf(row, cfg, num) {
    const sec = row >= cfg.womenRows[0] ? 'women' : 'men', vip = num != null ? isVip(row, num, cfg) : ((cfg.vip && cfg.vip[sec]) || []).some(v => v.row === row && v.from == null);
    const t = cfg.tiers[vip ? 'vip' : 'regular'];
    return { ...t, key: vip ? 'vip' : 'regular', vip, section: sec, price: t.single, name: (sec === 'men' ? "Men's " : "Women's ") + (vip ? 'VIP' : 'section') };
  }
  const neighbours = (a, b) => a.section === b.section && (
    (a.row === b.row && a.side === b.side && Math.abs(a.num - b.num) === 1) ||
    (Math.abs(a.row - b.row) === 1 && Math.abs(a.x - b.x) < 0.4));
  function clusters(list) {             // seats sitting together (same section, touching)
    const left = new Set(list.map(s => s.id)), out = [];
    list.forEach(s => {
      if (!left.has(s.id)) return;
      const c = [s]; left.delete(s.id);
      for (let i = 0; i < c.length; i++) list.forEach(t => { if (left.has(t.id) && neighbours(c[i], t)) { left.delete(t.id); c.push(t); } });
      out.push(c);
    });
    return out;
  }
  const label = s => s.kind === 'box' ? `Family box ${s.box}, seat ${s.num}` : `Row ${s.row}, seat ${s.num}`;
  // order = { seats: [ids], couples: [[menSeat, womenSeat]], boxes: { A1: extraChairs } }
  function validate(order, cfg) {
    const ids = [...new Set((order.seats || []).map(String))];
    const couples = order.couples || [], bx = order.boxes || {};
    const fail = error => ({ ok: false, error, lines: [], total: 0, full: 0 });
    for (const id of ids) if (!byId(id)) return fail('One of the seats does not exist.');
    const set = new Set(ids);
    // family boxes: whole box only
    const usedBoxes = new Set(ids.map(byId).filter(s => s.kind === 'box').map(s => s.box));
    Object.keys(bx).forEach(b => usedBoxes.add(b));
    if (usedBoxes.size && cfg.box && cfg.box.online === false) return fail('The family balcony boxes are booked by WhatsApp or email. Message us and we will arrange it.');
    for (const b of usedBoxes) {
      const all = boxSeats(b);
      if (!all.length) return fail('That family box does not exist.');
      if (!all.every(id => set.has(id))) return fail(`Family box ${b} is sold as a whole box only.`);
      const ex = +bx[b] || 0;
      if (ex < 0 || ex > cfg.box.extraMax || !Number.isInteger(ex)) return fail(`Box ${b} has room for up to ${cfg.box.extraMax} extra chairs.`);
    }
    // couples: exactly one men's seat + one women's seat each
    const inCouple = new Set();
    for (const p of couples) {
      if (!Array.isArray(p) || p.length !== 2) return fail('A couple ticket needs two seats.');
      const [a, b] = p.map(byId);
      if (!a || !b || !set.has(a.id) || !set.has(b.id)) return fail('A couple ticket seat is missing from the order.');
      const secs = [a.section, b.section].sort().join();
      if (secs !== 'men,women') return fail("A couple ticket is one seat in the men's section and one in the women's section.");
      if (inCouple.has(a.id) || inCouple.has(b.id)) return fail('A seat can only be in one couple ticket.');
      inCouple.add(a.id); inCouple.add(b.id);
    }
    const floor = ids.map(byId).filter(s => s.kind === 'floor');
    const lvl = {};
    clusters(floor.filter(s => !inCouple.has(s.id))).forEach(c => {
      const k = c.length >= cfg.groupMin2 ? 'group10' : c.length >= cfg.groupMin ? 'group5' : 'single';
      c.forEach(s => lvl[s.id] = k);
    });
    const lines = [];
    floor.forEach(s => {
      const z = zoneOf(s.row, cfg, s.num), couple = inCouple.has(s.id), k = couple ? 'pair' : lvl[s.id] || 'single';
      lines.push({ id: s.id, label: label(s), row: s.row, num: s.num, section: s.section, zone: z.name, vip: z.vip, full: z.single, price: z[k], kind: couple ? 'couple' : k === 'single' ? 'single' : 'group' });
    });
    ids.map(byId).filter(s => s.kind === 'box').forEach(s => lines.push({ id: s.id, label: label(s), row: 'Box ' + s.box, num: s.num, section: 'family', zone: 'Family box ' + s.box, full: cfg.box.seat, price: cfg.box.seat, kind: 'box' }));
    [...usedBoxes].forEach(b => { for (let k = 1; k <= (+bx[b] || 0); k++) lines.push({ id: `${b}+${k}`, label: `Family box ${b}, extra chair ${k}`, row: 'Box ' + b, num: 'extra ' + k, section: 'family', zone: 'Family box ' + b, full: cfg.box.extra, price: cfg.box.extra, kind: 'extra' }); });
    if (lines.length > cfg.maxSeatsPerOrder) return fail(`You can book up to ${cfg.maxSeatsPerOrder} places in one order.`);
    const order2 = { a: 'Box', b: 'Row' };
    lines.sort((p, q) => String(p.row).localeCompare(String(q.row), 'en', { numeric: true }) || String(p.num).localeCompare(String(q.num), 'en', { numeric: true }));
    return { ok: true, lines, total: r2(lines.reduce((a, l) => a + l.price, 0)), full: r2(lines.reduce((a, l) => a + l.full, 0)) };
  }
  // backwards-compatible helpers
  const seatPrice = (row, count, cfg, num) => zoneOf(row, cfg, num).price;
  return { seats, byId, boxes, boxSeats, isValidSeat, zoneOf, isVip, validate, clusters, neighbours, label, rowY, rowZ, rowZAt, seatPrice, HALF };
});
