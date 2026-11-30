// ===== Event settings: edit prices, sections and details here =====
module.exports = {
  event: {
    title: 'Eye for an Eye',
    venue: 'The Pavilion Jerusalem',
    address: 'Jaffa Road 97 (Clal Center), Jerusalem',
    dateLabel: 'Monday 7 December 2026 (27 Kislev), 4th night of Chanukah. Doors 7:30 pm, film 8:30 pm',
    dateShort: 'Monday 7 December 2026',
    doors: '7:30 pm', start: '8:30 pm',
    startISO: '2026-12-07T20:30:00+02:00',   // Jerusalem time, used for the countdown
    contactEmail: 'tickets@tripledot.team',
  },
  currency: 'ils',          // Stripe currency code
  symbol: '₪',
  // Prices in shekels. Each seat is VIP or regular; couples and groups of 5 / 10 pay the lower price per seat.
  tiers: {
    vip:     { name: 'VIP',     single: 230,    pair: 230, group5: 230, group10: 230 },   // VIP: one price, no couple/group discount
    regular: { name: 'Regular', single: 190, pair: 175, group5: 175, group10: 160 },
  },
  // Which seats are VIP: men's rows 6–10 (middle seats), women's row 13 (whole row) and row 14 seats 8 to 19
  vip: { men: [{ row: 6, from: 10, to: 22 }, { row: 7, from: 10, to: 22 }, { row: 8, from: 9, to: 21 }, { row: 9, from: 9, to: 20 }, { row: 10, from: 9, to: 20 }], women: [{ row: 13 }, { row: 14, from: 8, to: 19 }] },
  // Rows 1–12 are the men's section, 13–18 the women's section
  menRows: [1, 12], womenRows: [13, 18],
  // Couple ticket: one seat in the men's section + one in the women's section, both at the couple price
  // Groups: 5 or 10 seats sitting together. Bigger groups and the family balcony boxes book by WhatsApp or email.
  groupMin: 5, groupMin2: 10,
  box: { online: false },
  contact: { whatsapp: '972535302982', whatsappLabel: '+972 53-530-2982', email: 'tickets@tripledot.team' },
  maxSeatsPerOrder: 40,
  cartMinutes: 15,          // seats in a cart are held for this person this long
  checkoutMinutes: 30,      // once they go to Stripe, seats stay held while they pay (Stripe's minimum is 30)
};
