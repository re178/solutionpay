require('dotenv').config();
const express = require('express');
const rateLimit = require('express-rate-limit');
const path = require('path');

const app = express();

// ✅ FIX 1: Render is a single-layer proxy — must trust X-Forwarded-For
// so express-rate-limit sees the real client IP, not the proxy IP.
app.set('trust proxy', 1);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Config ----------
const {
  MPESA_ENV = 'sandbox',
  MPESA_CONSUMER_KEY,
  MPESA_CONSUMER_SECRET,
  MPESA_SHORTCODE,
  MPESA_PASSKEY,
  MPESA_CALLBACK_URL,
  MPESA_TRANSACTION_TYPE = 'CustomerPayBillOnline',
  PORT = 3000,
} = process.env;

const BASE = MPESA_ENV === 'production'
  ? 'https://api.safaricom.co.ke'
  : 'https://sandbox.safaricom.co.ke';

if (!MPESA_CONSUMER_KEY || !MPESA_CONSUMER_SECRET || !MPESA_SHORTCODE || !MPESA_PASSKEY || !MPESA_CALLBACK_URL) {
  console.error('❌ Missing required M-Pesa environment variables. See .env.example');
  process.exit(1);
}

// ---------- In-memory payment store ----------
// checkoutRequestId -> { status, resultCode, message, receipt, ... }
// Note: resets on restart. Fine for a stateless simple site.
const payments = new Map();

// ---------- Helpers ----------
function timestamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function normalizePhone(input) {
  let p = String(input).replace(/[^\d+]/g, '');
  if (p.startsWith('+')) p = p.slice(1);
  if (p.startsWith('0')) p = '254' + p.slice(1);
  if (/^(7|1)\d{8}$/.test(p)) p = '254' + p;
  if (!/^254\d{9}$/.test(p)) {
    throw new Error('Invalid phone number. Use 07XXXXXXXX, 01XXXXXXXX, or 254XXXXXXXXX');
  }
  return p;
}

// ✅ FIX 2: Always log Daraja's raw response so Render Logs shows the real reason.
async function getAccessToken() {
  const creds = Buffer.from(`${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`).toString('base64');
  const url = `${BASE}/oauth/v1/generate?grant_type=client_credentials`;
  const res = await fetch(url, { headers: { Authorization: `Basic ${creds}` } });
  const text = await res.text();

  console.log(`[Daraja OAuth] status=${res.status} url=${url}`);
  console.log(`[Daraja OAuth] response=${text}`);

  if (!res.ok) throw new Error(`Daraja OAuth failed (${res.status}): ${text}`);

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Daraja OAuth returned non-JSON response: ${text}`);
  }
  if (!data.access_token) throw new Error(`Daraja OAuth returned no token: ${text}`);
  return data.access_token;
}

// ---------- Rate limit ----------
app.use('/api/pay', rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  message: { error: 'Too many payment requests. Please wait a minute and try again.' },
}));

// ---------- Initiate STK Push ----------
app.post('/api/pay', async (req, res) => {
  try {
    const { phone, amount } = req.body;

    if (!phone) return res.status(400).json({ error: 'Phone number is required' });

    const amt = Number(amount);
    if (!Number.isInteger(amt) || amt < 1) {
      return res.status(400).json({ error: 'Amount must be a whole number of at least KES 1' });
    }
    if (amt > 250000) {
      return res.status(400).json({ error: 'Amount cannot exceed KES 250,000' });
    }

    const msisdn = normalizePhone(phone);
    const ts = timestamp();
    const password = Buffer.from(`${MPESA_SHORTCODE}${MPESA_PASSKEY}${ts}`).toString('base64');
    const token = await getAccessToken();

    const body = {
      BusinessShortCode: MPESA_SHORTCODE,
      Password: password,
      Timestamp: ts,
      TransactionType: MPESA_TRANSACTION_TYPE,
      Amount: amt,
      PartyA: msisdn,
      PartyB: MPESA_SHORTCODE,
      PhoneNumber: msisdn,
      CallBackURL: MPESA_CALLBACK_URL,
      AccountReference: 'PAY' + Date.now(),
      TransactionDesc: 'Payment',
    };

    const r = await fetch(`${BASE}/mpesa/stkpush/v1/processrequest`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }

    console.log(`[STK Push] status=${r.status} response=${text}`);

    if (!r.ok || String(data.ResponseCode) !== '0') {
      return res.status(400).json({
        error: data.errorMessage || data.ResponseDescription || 'Failed to initiate payment',
        details: data,
      });
    }

    const id = data.CheckoutRequestID;
    payments.set(id, {
      status: 'pending',
      merchantRequestId: data.MerchantRequestID,
      checkoutRequestId: id,
      phone: msisdn,
      amount: amt,
      createdAt: Date.now(),
    });

    // Auto-timeout after 2 minutes if no callback arrives
    setTimeout(() => {
      const p = payments.get(id);
      if (p && p.status === 'pending') {
        p.status = 'timeout';
        p.message = 'No response from M-Pesa. Payment was not completed.';
      }
    }, 120000);

    return res.json({
      checkoutRequestId: id,
      customerMessage: data.CustomerMessage,
      message: 'STK push sent. Check your phone and enter your M-Pesa PIN.',
    });
  } catch (err) {
    console.error('pay error:', err.message);
    return res.status(500).json({ error: err.message || 'Server error' });
  }
});

// ---------- Poll status ----------
app.get('/api/status/:id', (req, res) => {
  const p = payments.get(req.params.id);
  if (!p) return res.status(404).json({ status: 'unknown' });
  res.json({
    status: p.status,
    resultCode: p.resultCode,
    message: p.message,
    receipt: p.receipt,
    amount: p.amountPaid ?? p.amount,
  });
});

// ---------- Daraja callback ----------
// Safaricom POSTs here after the user enters (or cancels) their PIN.
// We respond 200 immediately, then process.
// PRODUCTION NOTE: restrict by IP allowlist if possible.
app.post('/api/callback', (req, res) => {
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });

  try {
    const cb = req.body?.Body?.stkCallback;
    if (!cb) return;

    const p = payments.get(cb.CheckoutRequestID);
    if (!p) return;                       // unknown → ignore
    if (p.status !== 'pending') return;   // duplicate callback → ignore

    p.resultCode = cb.ResultCode;

    if (Number(cb.ResultCode) === 0) {
      const items = cb.CallbackMetadata?.Item || [];
      const get = name => items.find(i => i.Name === name)?.Value;
      p.status = 'success';
      p.message = 'Payment successful';
      p.receipt = get('MpesaReceiptNumber');
      p.amountPaid = get('Amount');
      p.transactionDate = get('TransactionDate');
    } else {
      p.status = 'failed';
      p.message = cb.ResultDesc || 'Payment failed';
    }
  } catch (e) {
    console.error('callback error:', e.message);
  }
});

// ---------- Health ----------
app.get('/health', (_req, res) => res.json({ ok: true, env: MPESA_ENV }));

// ---------- Start ----------
app.listen(PORT, () => {
  console.log(`✅ Server running on http://localhost:${PORT} (${MPESA_ENV})`);
  console.log(`   Callback URL: ${MPESA_CALLBACK_URL}`);
});
