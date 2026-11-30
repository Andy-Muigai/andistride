// Andistride by Andifusion — website + checkout backend
// Serves the shop from /public, reads products & prices from data/products.json,
// and takes orders paid by M-Pesa (manual paybill now, automatic STK Push later).
require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');

const {
  PAYMENT_MODE = 'manual', // manual | stk
  MPESA_ENV = 'sandbox', MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET,
  MPESA_SHORTCODE, MPESA_PASSKEY, PUBLIC_URL, TEST_AMOUNT,
  ADMIN_TOKEN, PORT = 3000,
} = process.env;

const DARAJA = MPESA_ENV === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';
const VAT_RATE = 0.16;

// ---------- Catalogue (edit data/products.json to change products, prices, stock, delivery) ----------
const CATALOGUE_FILE = path.join(__dirname, 'data', 'products.json');
const catalogue = () => JSON.parse(fs.readFileSync(CATALOGUE_FILE, 'utf8'));
const priceForSize = (cat, size) => (cat.priceBands.find((b) => size >= b.min && size <= b.max) || {}).price;
// Multi-pair discount: KSh X off every pair when buying minQty or more
const multiBuyOff = (cat, qty) => (cat.multiBuy && qty >= cat.multiBuy.minQty ? cat.multiBuy.amountOffEach : 0);

// ---------- Orders store (JSON file; move to a database before heavy use) ----------
const DB_FILE = path.join(__dirname, 'orders.json');
const load = () => (fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) : {});
const save = (db) => fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
const newOrderNo = (db) => {
  let n;
  do { n = 'AND-' + Math.floor(10000 + Math.random() * 90000); } while (db[n]);
  return n;
};

// KRA PIN: letter A (individual) or P (company), 9 digits, a letter — e.g. A012345678Z
const normalisePin = (raw) => String(raw || '').trim().toUpperCase().replace(/\s/g, '');
const validPin = (pin) => /^[AP]\d{9}[A-Z]$/.test(pin);

function normalisePhone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (/^0[17]\d{8}$/.test(d)) return '254' + d.slice(1);
  if (/^254[17]\d{8}$/.test(d)) return d;
  return null;
}
function timestamp() {
  return new Date(Date.now() + 3 * 3600 * 1000).toISOString().replace(/[-:T]/g, '').slice(0, 14);
}
async function getToken() {
  const auth = Buffer.from(`${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`).toString('base64');
  const r = await fetch(`${DARAJA}/oauth/v1/generate?grant_type=client_credentials`, { headers: { Authorization: `Basic ${auth}` } });
  if (!r.ok) throw new Error(`Token request failed: ${r.status} ${await r.text()}`);
  return (await r.json()).access_token;
}
async function stkPush({ phone, amount, orderNo }) {
  const ts = timestamp();
  const password = Buffer.from(MPESA_SHORTCODE + MPESA_PASSKEY + ts).toString('base64');
  const token = await getToken();
  const r = await fetch(`${DARAJA}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      BusinessShortCode: MPESA_SHORTCODE, Password: password, Timestamp: ts,
      TransactionType: 'CustomerPayBillOnline', Amount: amount,
      PartyA: phone, PartyB: MPESA_SHORTCODE, PhoneNumber: phone,
      CallBackURL: `${PUBLIC_URL}/api/mpesa/callback`,
      AccountReference: orderNo, TransactionDesc: 'Andistride order',
    }),
  });
  const data = await r.json();
  if (!r.ok || data.ResponseCode !== '0') throw new Error(`STK push failed: ${JSON.stringify(data)}`);
  return data;
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// Public catalogue for the website
app.get('/api/catalogue', (_req, res) => {
  const cat = catalogue();
  res.json({ ...cat, paymentMode: PAYMENT_MODE === 'stk' ? 'stk' : 'manual' });
});

// Place an order. Prices are always worked out here, never trusted from the browser.
app.post('/api/order', async (req, res) => {
  try {
    const cat = catalogue();
    const { code, size, qty = 1, name, town, stage = '', phone, method = 'matatu', toyId = null, kraPin = '' } = req.body || {};
    const toyOnly = !code && !!toyId;          // a toy ordered on its own, at full price
    const product = toyOnly ? null : cat.products.find((p) => p.code === code);
    const s = Number(size), q = Number(qty);
    const msisdn = normalisePhone(phone);
    if (!toyOnly) {
      if (!product || !product.inStock) return res.status(400).json({ error: 'That style is not available.' });
      if (!Number.isInteger(s) || s < product.minSize || s > product.maxSize || product.soldOutSizes.includes(s))
        return res.status(400).json({ error: 'That size is not available.' });
      if (!Number.isInteger(q) || q < 1 || q > 10) return res.status(400).json({ error: 'Invalid quantity.' });
    }
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Please enter your name.' });
    if (!(town in cat.delivery)) return res.status(400).json({ error: 'Please choose your town.' });
    const methodInfo = cat.deliveryMethods.find((m) => m.id === method);
    if (!methodInfo || !(method in cat.delivery[town])) return res.status(400).json({ error: 'Please choose a delivery option.' });
    if (!msisdn) return res.status(400).json({ error: 'Enter a valid Safaricom number, e.g. 0712 345 678.' });
    const pin = normalisePin(kraPin);
    if (pin && !validPin(pin)) return res.status(400).json({ error: 'That KRA PIN doesn\'t look right. It should look like A012345678Z, or leave it blank.' });

    let toy = null;
    const bundleOn = cat.bundle && (!cat.bundle.endsAt || Date.now() <= Date.parse(cat.bundle.endsAt));
    if (toyOnly) {
      const t = (cat.toys || []).find((x) => x.id === toyId && x.inStock && x.price);
      if (!t) return res.status(400).json({ error: 'That toy is not available.' });
      toy = { id: t.id, name: t.name, brand: t.brand, listPrice: t.price, discountPercent: 0, price: t.price, image: t.image || null };
    } else if (toyId) {
      if (!bundleOn) return res.status(400).json({ error: 'The shoes + toy offer has ended.' });
      const t = (cat.toys || []).find((x) => x.id === toyId && x.inStock && x.price && !x.noBundle);
      if (!t) return res.status(400).json({ error: 'That toy is not available.' });
      const pct = (cat.bundle && cat.bundle.toyDiscountPercent) || 0;
      const price = Math.round((t.price * (100 - pct)) / 100 / 10) * 10;
      toy = { id: t.id, name: t.name, brand: t.brand, listPrice: t.price, discountPercent: pct, price, image: t.image || null };
    }
    const deliveryFee = cat.delivery[town][method];
    let item = null, total;
    if (toyOnly) total = toy.price + deliveryFee;
    else {
      const listUnit = priceForSize(cat, s);
      const multiOff = multiBuyOff(cat, q);
      const unit = listUnit - multiOff;
      item = { code, name: product.name, size: s, qty: q, unitPrice: unit, listPrice: listUnit, multiBuyOff: multiOff };
      total = unit * q + (toy ? toy.price : 0) + deliveryFee;
    }
    const db = load();
    const orderNo = newOrderNo(db);
    const order = {
      orderNo, key: require('crypto').randomBytes(6).toString('hex'),
      status: 'AWAITING_CONFIRMATION', mode: PAYMENT_MODE, createdAt: new Date().toISOString(),
      customer: { name: String(name).trim(), phone: msisdn, town, stage: String(stage).slice(0, 80), kraPin: pin || null },
      delivery: { method, name: methodInfo.name },
      item, toy, deliveryFee, total,
    };

    db[orderNo] = order;
    save(db);
    console.log(`New order ${orderNo}: ${item ? `${item.name} size ${s} x${q}` : 'toy'}${toy ? ` + ${toy.name}` : ''} → ${town} by ${methodInfo.name}, KSh ${total}`);
    res.json({ orderNo, key: order.key, total });
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: 'Could not place the order. Please try again or WhatsApp us.' });
  }
});

// Safaricom result (used when PAYMENT_MODE=stk)
app.post('/api/mpesa/callback', (req, res) => {
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  const cb = req.body?.Body?.stkCallback;
  if (!cb) return;
  const db = load();
  const order = Object.values(db).find((o) => o.checkoutRequestId === cb.CheckoutRequestID);
  if (!order || order.status === 'PAID') return;
  if (cb.ResultCode === 0) {
    const meta = Object.fromEntries((cb.CallbackMetadata?.Item || []).map((i) => [i.Name, i.Value]));
    order.status = Number(meta.Amount) === Number(order.chargedAmount) ? 'PAID' : 'AMOUNT_MISMATCH';
    order.mpesaReceipt = meta.MpesaReceiptNumber;
    order.paidAt = new Date().toISOString();
    console.log(`\n=== PAID ${order.orderNo} — issue eTIMS invoice ===\n` + JSON.stringify(etimsLines(order), null, 2));
  } else {
    order.status = 'FAILED';
    order.failReason = cb.ResultDesc;
  }
  db[order.orderNo] = order;
  save(db);
});

// Customer's private order page (needs the order's key)
function customerOrder(req) {
  const o = load()[req.params.orderNo];
  return o && o.key && req.query.k === o.key ? o : null;
}
app.get('/api/orders/:orderNo', (req, res) => {
  const o = customerOrder(req);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  const cat = catalogue();
  const product = o.item ? cat.products.find((p) => p.code === o.item.code) : null;
  res.json({
    orderNo: o.orderNo, status: o.status, mode: PAYMENT_MODE === 'stk' ? 'stk' : 'manual',
    item: o.item || null, image: product ? product.image : (o.toy && o.toy.image) || null, town: o.customer.town, name: o.customer.name,
    deliveryName: o.delivery ? o.delivery.name : 'Matatu parcel', deliveryMethod: o.delivery ? o.delivery.method : 'matatu',
    mapsUrl: cat.business.mapsUrl, shopName: cat.business.shopName,
    toy: o.toy || null, deliveryFee: o.deliveryFee, total: o.total, note: o.note || null, failReason: o.failReason || null,
    paybill: cat.business.paybill, account: cat.business.account, whatsapp: cat.business.whatsapp,
  });
});
app.post('/api/orders/:orderNo/pay', async (req, res) => {
  const o = customerOrder(req);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  if (PAYMENT_MODE !== 'stk') return res.status(400).json({ error: 'Pay using the paybill details shown.' });
  if (!['AWAITING_PAYMENT', 'FAILED'].includes(o.status)) return res.status(400).json({ error: 'This order is not ready for payment.' });
  try {
    o.chargedAmount = TEST_AMOUNT ? Number(TEST_AMOUNT) : o.total;
    const push = await stkPush({ phone: o.customer.phone, amount: o.chargedAmount, orderNo: o.orderNo });
    const db = load();
    db[o.orderNo] = { ...db[o.orderNo], status: 'PENDING', chargedAmount: o.chargedAmount, checkoutRequestId: push.CheckoutRequestID, failReason: null };
    save(db);
    res.json({ status: 'PENDING' });
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: 'Could not send the M-Pesa prompt. Please try again.' });
  }
});

// Admin: list orders and update their status
const isAdmin = (req) => {
  if (!ADMIN_TOKEN) return false;
  const q = typeof req.query.token === 'string' ? req.query.token.replace(/ /g, '+') : '';
  return q === ADMIN_TOKEN || req.get('x-admin-token') === ADMIN_TOKEN;
};
const STATUSES = ['AWAITING_CONFIRMATION', 'UNAVAILABLE', 'AWAITING_PAYMENT', 'PENDING', 'PAID', 'DISPATCHED', 'DELIVERED', 'CANCELLED', 'FAILED', 'AMOUNT_MISMATCH'];
app.get('/api/admin/orders', (req, res) => {
  if (!isAdmin(req)) return res.sendStatus(401);
  const orders = Object.values(load()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  res.json(orders.map((o) => ({ ...o, etims: etimsLines(o) })));
});
app.post('/api/admin/orders/:orderNo/status', (req, res) => {
  if (!isAdmin(req)) return res.sendStatus(401);
  const { status, mpesaCode, etimsNo, note } = req.body || {};
  if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status' });
  const db = load();
  const o = db[req.params.orderNo];
  if (!o) return res.sendStatus(404);
  o.status = status;
  if (mpesaCode) o.mpesaReceipt = String(mpesaCode).toUpperCase().slice(0, 20);
  if (etimsNo !== undefined) o.etimsNo = String(etimsNo).slice(0, 40);
  if (note !== undefined) o.note = String(note).slice(0, 200);
  o[status.toLowerCase() + 'At'] = new Date().toISOString();
  save(db);
  res.json({ ...o, etims: etimsLines(o) });
});
// Admin: record a sale made in the shop (walk-in). Prices come from the catalogue;
// a toy's price can be overridden (e.g. a shop discount). Saved as already collected.
app.post('/api/admin/walkin', (req, res) => {
  if (!isAdmin(req)) return res.sendStatus(401);
  const cat = catalogue();
  const { lines = [], name = '', phone = '', kraPin = '', payment = 'mpesa', mpesaCode = '', note = '' } = req.body || {};
  if (!Array.isArray(lines) || !lines.length || lines.length > 20) return res.status(400).json({ error: 'Add at least one item.' });
  const pin = normalisePin(kraPin);
  if (pin && !validPin(pin)) return res.status(400).json({ error: 'KRA PIN should look like A012345678Z.' });
  const msisdn = phone ? normalisePhone(phone) : null;
  if (phone && !msisdn) return res.status(400).json({ error: 'Phone number doesn\'t look right.' });
  if (!['mpesa', 'cash'].includes(payment)) return res.status(400).json({ error: 'Choose M-Pesa or cash.' });

  const shoes = lines.filter((l) => l.kind === 'shoe');
  const pairs = shoes.reduce((n, l) => n + (Number(l.qty) || 0), 0);
  const off = multiBuyOff(cat, pairs);
  const bundleOn = cat.bundle && (!cat.bundle.endsAt || Date.now() <= Date.parse(cat.bundle.endsAt));
  let bundleUsed = false;
  const out = [];
  for (const l of lines) {
    const q = Number(l.qty) || 1;
    if (!Number.isInteger(q) || q < 1 || q > 50) return res.status(400).json({ error: 'Invalid quantity.' });
    if (l.kind === 'shoe') {
      const p = cat.products.find((x) => x.code === l.code);
      const s = Number(l.size);
      if (!p || !Number.isInteger(s) || s < p.minSize || s > p.maxSize) return res.status(400).json({ error: 'Check the shoe style and size.' });
      const list = priceForSize(cat, s);
      out.push({ kind: 'shoe', code: p.code, name: p.name, size: s, qty: q, listPrice: list, unitPrice: list - off, multiBuyOff: off });
    } else if (l.kind === 'toy') {
      const t = (cat.toys || []).find((x) => x.id === l.id);
      if (!t) return res.status(400).json({ error: 'Unknown toy.' });
      let unit = t.price || 0, pct = 0;
      if (pairs > 0 && bundleOn && !bundleUsed && !t.noBundle && t.price) {
        pct = cat.bundle.toyDiscountPercent || 0;
        unit = Math.round((t.price * (100 - pct)) / 100 / 10) * 10;
        bundleUsed = true;
      }
      if (l.price !== undefined && l.price !== '' && l.price !== null) {
        const p = Number(l.price);
        if (!Number.isFinite(p) || p <= 0 || p > 100000) return res.status(400).json({ error: 'Check the toy price.' });
        if (Math.round(p) !== unit) pct = 0;
        unit = Math.round(p);
      }
      out.push({ kind: 'toy', id: t.id, name: t.name, qty: q, listPrice: t.price || unit, unitPrice: unit, discountPercent: pct });
    } else return res.status(400).json({ error: 'Unknown item type.' });
  }
  const total = out.reduce((n, l) => n + l.unitPrice * l.qty, 0);
  const db = load();
  const orderNo = newOrderNo(db);
  const now = new Date().toISOString();
  const order = {
    orderNo, key: require('crypto').randomBytes(6).toString('hex'), channel: 'walkin',
    status: 'DELIVERED', mode: 'shop', createdAt: now, paidAt: now, deliveredAt: now,
    customer: { name: String(name).trim().slice(0, 80) || 'Walk-in customer', phone: msisdn || '', town: 'Shop', stage: '', kraPin: pin || null },
    delivery: { method: 'walkin', name: 'Sold in shop' },
    lines: out, deliveryFee: 0, total,
    payment, mpesaReceipt: payment === 'mpesa' ? String(mpesaCode).toUpperCase().trim().slice(0, 20) || null : null,
    note: String(note).slice(0, 200) || undefined,
  };
  db[orderNo] = order;
  save(db);
  console.log(`Walk-in sale ${orderNo}: KSh ${total} (${payment})`);
  res.json({ ...order, etims: etimsLines(order) });
});

// Kept for older links
app.post('/api/admin/orders/:orderNo/paid', (req, res) => {
  req.body = { ...(req.body || {}), status: 'PAID' };
  req.url = `/api/admin/orders/${req.params.orderNo}/status`;
  app.handle(req, res);
});

function etimsLines(o) {
  const split = (gross) => { const net = +(gross / (1 + VAT_RATE)).toFixed(2); return { gross, net, vat: +(gross - net).toFixed(2) }; };
  const head = {
    customer: o.customer.name,
    customerPin: o.customer.kraPin || null,
    reference: `${o.orderNo} / ${o.payment === 'cash' ? 'Cash' : 'M-Pesa ' + (o.mpesaReceipt || '-')}`,
  };
  if (o.lines) {
    return {
      ...head,
      lines: o.lines.map((l) => ({
        item: l.kind === 'shoe'
          ? `${l.name} (${l.code}) size ${l.size}${l.multiBuyOff ? ` (KSh ${l.multiBuyOff} off each, multi-pair)` : ''}`
          : `${l.name} (toy${l.discountPercent ? `, ${l.discountPercent}% bundle discount` : ''})`,
        qty: l.qty, unitPriceInclVAT: l.unitPrice, ...split(l.unitPrice * l.qty),
      })),
      totalInclVAT: o.total,
    };
  }
  return {
    ...head,
    lines: [
      ...(o.item ? [{ item: `${o.item.name} (${o.item.code}) size ${o.item.size}${o.item.multiBuyOff ? ` (KSh ${o.item.multiBuyOff} off each, multi-pair)` : ''}`, qty: o.item.qty, unitPriceInclVAT: o.item.unitPrice, ...split(o.item.unitPrice * o.item.qty) }] : []),
      ...(o.toy ? [{ item: `${o.toy.name} (toy${o.toy.discountPercent ? `, ${o.toy.discountPercent}% bundle discount` : ''})`, qty: 1, unitPriceInclVAT: o.toy.price, ...split(o.toy.price) }] : []),
      ...(o.deliveryFee > 0 ? [{ item: `Delivery (${o.delivery ? o.delivery.name : 'Matatu parcel'}) to ${o.customer.town}`, qty: 1, unitPriceInclVAT: o.deliveryFee, ...split(o.deliveryFee) }] : []),
    ],
    totalInclVAT: o.total,
  };
}

app.get('/healthz', (_req, res) => res.type('text').send('ok'));

app.listen(PORT, () => {
  console.log(`Andistride on :${PORT} — payments: ${PAYMENT_MODE}`);
  // Keep the free Render instance awake: ping our own public URL every 10 minutes.
  const selfUrl = process.env.RENDER_EXTERNAL_URL || PUBLIC_URL;
  if (selfUrl && process.env.KEEP_AWAKE !== 'off') {
    setInterval(() => { fetch(`${selfUrl}/healthz`).catch(() => {}); }, 10 * 60 * 1000);
  }
});
