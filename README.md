# Eye for an Eye: tickets website

The website, the 3D hall, seat holds, accounts, Stripe payments and the organiser's attendee list, all in one small Node.js app.

## What it does

- **Seat holds:** the moment someone puts a seat in their cart, it is held for them for **15 minutes**. Nobody else can take it. A countdown shows in the order bar. When they go to pay, the seats stay theirs while they're on the Stripe page (up to 30 minutes, Stripe's minimum).
- **Accounts:** customers create an account (name, phone, email, password) when they check out. **My tickets** (`/tickets.html`) shows their bookings and printable tickets.
- **Payments:** Stripe Checkout in shekels. A seat only counts as sold once Stripe confirms the payment. Unpaid holds expire and the seats go back on sale.
- **Organiser list:** `/admin.html` (admin password). Every paid seat, sorted by row and seat, with name, phone, email, booking number and a check-in box. **Print list** prints it as a door sheet, and **Download spreadsheet** gives a CSV that opens in Excel.
- **The Pavilion seat map** (from the venue's official plans, in `pricing.js`): rows 1–12 men's section, rows 13–18 women's section, 13 family boxes (A1–A3, B1–B3, F1–F3, C1, C2, E1, E2). The chairs around the stage are not sold.
- **Prices and rules** (edit in `config.js`): men rows 1–3 ₪230, rows 4–12 ₪190, women rows 13–18 ₪175. Family boxes ₪190 a seat, sold as a whole box only, plus up to 3 extra chairs at ₪160. Couple ticket = exactly one men's seat + one women's seat, ₪20 off. Groups save ₪15 a seat from 5 and ₪30 from 10, but only for seats that really sit together (same row, or rows right behind each other). The server checks all of this, so the rules can't be bypassed.

## 1. Put the videos in

Copy the `video` folder from the website you already unzipped (`eye-for-an-eye-website/assets/video`) into this app's `public/assets/` folder, so you have `public/assets/video/behind-the-scenes.mp4`, `teaser-1.mp4` and so on. (`screen-loop.mp4` is already included.)

## 2. Run it on your computer (demo mode)

1. Install Node.js (version 18 or newer) from https://nodejs.org.
2. In this folder, copy `.env.example` to `.env` and set `ADMIN_PASSWORD` and `SESSION_SECRET`.
3. Open a terminal in this folder and run:
   ```
   npm install
   npm start
   ```
4. Open http://localhost:3000. Without Stripe keys it runs in **demo mode**: orders are marked paid without payment, so you can test everything. Demo orders are labelled "(demo)" in the admin list.

To start over with no orders, stop the server and delete `data/db.json`.

## 3. Connect Stripe

1. In Stripe go to **Developers → API keys → Create restricted key**. Give it **Write** access to *Checkout Sessions* and *Payment Intents*, **Read** to everything else it asks for, and paste it (`rk_test_...` while testing, `rk_live_...` for real money) into `STRIPE_API_KEY` in `.env`. Never share a live key or put it in the website files.
   - Your Stripe account must be opened in a country Stripe supports (Belgium works; Israel isn't supported yet), with a bank account in that country. Customers can still pay in shekels.
   - Also copy the **Publishable key** (`pk_test_...` / `pk_live_...`) into `STRIPE_PUBLISHABLE_KEY`. It's safe in the browser; the payment page uses it.
   - Customers pay on our own page (`pay.html`), designed like the rest of the site. The card boxes inside it are Stripe's secure fields, so card numbers never touch this server.
2. Go to **Developers → Webhooks → Add endpoint**:
   - URL: `https://YOUR-DOMAIN/api/stripe/webhook`
   - Events: `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`
   - Copy the **Signing secret** (`whsec_...`) into `STRIPE_WEBHOOK_SECRET`.
3. Set `BASE_URL` to your real address, e.g. `https://tickets.tripledot.team`.
4. Restart the server. Test with Stripe's test card `4242 4242 4242 4242`, any future date and any CVC, then switch to live keys.

If a payment comes in for a different amount than the order (should never happen), the order is marked **check** in the admin list instead of paid, so you can look at it in Stripe.

The app also checks the payment with Stripe when the customer comes back to My tickets, so orders still confirm if the webhook is late.

## 4. Put it online

Any Node host works, for example **Render**, **Railway** or a small VPS:

- Start command: `npm start`
- Add the same settings from `.env` as environment variables in the host's dashboard.
- Bookings are saved in `data/db.json`. On Render or Railway, attach a **persistent disk/volume** mounted at the app's `data` folder, or bookings are lost when the server restarts.
- Use HTTPS (all these hosts give it to you).

## Files

| File | What it is |
|---|---|
| `config.js` | Event details, price zones, discounts, hold times |
| `pricing.js` | Price calculation, shared by server and website so they always match |
| `server.js` | Accounts, seat holds, Stripe, admin list |
| `public/index.html` | The website and 3D hall |
| `public/tickets.html` | Customer's My tickets page |
| `public/admin.html` | Organiser's attendee list |
| `data/db.json` | All accounts and bookings (created automatically; back it up) |

Passwords are stored hashed (scrypt) and logins use signed cookies. Keep `.env` and `data/db.json` private.

Questions: tickets@tripledot.team

## tickets@ inbox (admin → Inbox)

Mail sent to tickets@tripledot.team shows up at /inbox.html (same admin password). From there you can read, reply, forward, attach files, save drafts and schedule emails up to 30 days ahead.

- Sending goes through Resend (`RESEND_API_KEY`, `EMAIL_FROM`).
- Receiving: Cloudflare Email Routing sends tickets@ to a small Cloudflare Email Worker, which posts each email to `/api/inbound`. Put the same random text in `INBOUND_SECRET` on Render and in the worker.
