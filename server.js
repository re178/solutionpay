require('dotenv').config();
const express = require('express');
const rateLimit = require('express-rate-limit');
const path = require('path');

const app = express();

// Render is a single-layer proxy — trust X-Forwarded-For for real client IPs
app.set('trust proxy', 1);

app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Config ----------
const {
  MPESA_ENV = 'sandbox',
  MPESA_CONSUMER_KEY,
  MPESA_CONSUMER_SECRET,
  MPESA_SHORTCODE,       // Store / Head-Office number (PayBill: the PayBill; Till: the store number)
  MPESA_PARTY_B,         // Till number — only required when the shortcode is a Buy Goods (Till)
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

// If using a Till (Buy Goods), MPESA_PARTY_B is required and must differ from MPESA_SHORTCODE.
if (MPESA_TRANSACTION_TYPE === 'CustomerBuyGoodsOnline' && !MPESA_PARTY_B) {
  console.error('❌ MPESA_TRANSACTION_TYPE=CustomerBuyGoodsOnline requires MPESA_PARTY_B (the till number).');
  process.exit(1);
}

// The value used as PartyB in STK Push requests
const PARTY_B = MPESA_PARTY_B || MPESA_SHORTCODE;

// ---------- In-memory payment store ----------
// checkoutRequestId -> { status, resultCode, message, receipt, ... }
const payments = new Map();

// ---------- Request logger: proves whether Safaricom reaches us ----------
app.use((req, _res, next) => {
  if (req.path.startsWith('/api/')) {
    console.log(`[REQ] ${req.method} ${req.path} ip=${req.ip}`);
  }
  next();
});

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

async function getAccessToken() {
  const creds = Buffer.from(`${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`).toString('base64');
  const url = `${BASE}/oauth/v1/generate?grant_type=client_credentials`;
  const res = await fetch(url, { headers: { Authorization: `Basic ${creds}` } });
  const text = await res.text();

  console.log(`[Daraja OAuth] status=${res.status} response=${text}`);
  if (!res.ok) throw new Error(`Daraja OAuth failed (${res.status}): ${text}`);

  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error(`Daraja OAuth returned non-JSON: ${text}`); }
  if (!data.access_token) throw new Error(`Daraja OAuth returned no token: ${text}`);
  return data.access_token;
}

// ---------- STK Push Query: fallback when the callback is lost ----------
async function queryStkStatus(checkoutRequestId) {
  const ts = timestamp();
  const password = Buffer.from(`${MPESA_SHORTCODE}${MPESA_PASSKEY}${ts}`).toString('base64');
  const token = await getAccessToken();

  const body = {
    BusinessShortCode: MPESA_SHORTCODE,
    Password: password,
    Timestamp: ts,
    CheckoutRequestID: checkoutRequestId,
  };

  const r = await fetch(`${BASE}/mpesa/stkpushquery/v1/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const text = await r.text();
  console.log(`[STK Query] status=${r.status} response=${text}`);

  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }

  const code = String(data.ResultCode ?? data.errorCode ?? '');
  if (code === '4999' || code === '500.001.1001') {
    return { status: 'pending', resultCode: code, message: 'Still processing' };
  }
  if (code === '0') {
    return { status: 'success', resultCode: code, message: 'Payment successful (confirmed via STK Query)', receipt: null };
  }
  return {
    status: 'failed',
    resultCode: code || String(r.status),
    message: data.ResultDesc || data.errorMessage || data.ResponseDescription || 'Payment failed',
  };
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

    // AccountReference kept to 12 chars — some production paybills reject longer
    const accountRef = ('PAY' + Date.now().toString().slice(-9)).slice(0, 12);

    const body = {
      BusinessShortCode: MPESA_SHORTCODE,   // Store / Head-Office number (for Till) or PayBill
      Password: password,
      Timestamp: ts,
      TransactionType: MPESA_TRANSACTION_TYPE,
      Amount: amt,
      PartyA: msisdn,
      PartyB: PARTY_B,                      // Till number (for Buy Goods) or PayBill (for PayBill)
      PhoneNumber: msisdn,
      CallBackURL: MPESA_CALLBACK_URL,
      AccountReference: accountRef,
      TransactionDesc: 'Payment',
    };

    // Log the request body so the pairing of BusinessShortCode / PartyB is always visible
    console.log(`[STK Push] request body: ${JSON.stringify(body)}`);

    const r = await fetch(`${BASE}/mpesa/stkpush/v1/processrequest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }

    console.log(`[STK Push] status=${r.status} callback=${MPESA_CALLBACK_URL} response=${text}`);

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
      lastQueryAt: 0,
      queryAttempts: 0,
    });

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

// ---------- Poll status (also drives the STK Query fallback) ----------
app.get('/api/status/:id', async (req, res) => {
  const id = req.params.id;
  const p = payments.get(id);
  if (!p) return res.status(404).json({ status: 'unknown' });

  if (p.status === 'pending' && Date.now() - p.createdAt > 8000) {
    if (Date.now() - p.lastQueryAt > 10000 && p.queryAttempts < 8) {
      p.lastQueryAt = Date.now();
      p.queryAttempts += 1;
      try {
        const q = await queryStkStatus(id);
        if (q.status === 'success') {
          p.status = 'success';
          p.message = q.message;
          p.resultCode = q.resultCode;
          if (q.receipt) p.receipt = q.receipt;
        } else if (q.status === 'failed') {
          p.status = 'failed';
          p.message = q.message;
          p.resultCode = q.resultCode;
        }
      } catch (e) {
        console.error(`[STK Query] error for ${id}: ${e.message}`);
      }
    }
  }

  res.json({
    status: p.status,
    resultCode: p.resultCode,
    message: p.message,
    receipt: p.receipt,
    amount: p.amountPaid ?? p.amount,
    queryAttempts: p.queryAttempts,
  });
});

// ---------- Daraja callback ----------
app.post('/api/callback', (req, res) => {
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });

  try {
    console.log(`[CB] full body: ${JSON.stringify(req.body)}`);

    const cb = req.body?.Body?.stkCallback;
    if (!cb) return;

    const p = payments.get(cb.CheckoutRequestID);
    if (!p) {
      console.log(`[CB] unknown CheckoutRequestID ${cb.CheckoutRequestID} (server restarted or wrong order)`);
      return;
    }

    if (p.status !== 'pending') {
      if (p.status === 'success' && !p.receipt && Number(cb.ResultCode) === 0) {
        const items = cb.CallbackMetadata?.Item || [];
        const get = name => items.find(i => i.Name === name)?.Value;
        p.receipt = get('MpesaReceiptNumber') || p.receipt;
      }
      return;
    }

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
  console.log(`   Transaction type:  ${MPESA_TRANSACTION_TYPE}`);
  console.log(`   Shortcode (store): ${MPESA_SHORTCODE}`);
  console.log(`   PartyB   (till):   ${PARTY_B}${MPESA_PARTY_B ? '' : '  (falls back to shortcode)'}`);
  console.log(`   Callback URL:      ${MPESA_CALLBACK_URL}`);
});
