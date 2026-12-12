import crypto from 'crypto';

const PROJECT_ID = 'nextlevel-chat';
const FIREBASE_DB_URL = 'https://nextlevel-chat-default-rtdb.asia-southeast1.firebasedatabase.app';

let cachedAccessToken = { token: '', expiresAt: 0 };
let inFlightAccessTokenPromise = null;

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function normalizePrivateKey(pk) {
  let key = String(pk || '')
    .replace(/\u00A0/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\\n/g, '\n')
    .replace(/\r/g, '')
    .trim();
  // Rapikan jika ada enter acak dari aplikasi Catatan di tengah blok base64
  const m = key.match(/-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/);
  if (m && m[1]) {
    const bodyClean = m[1].replace(/\s+/g, '');
    const lines = bodyClean.match(/.{1,64}/g) || [];
    key = `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`;
  }
  return key;
}

function parseServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT || '';
  if (!raw.trim()) {
    return { sa: null, reason: 'FIREBASE_SERVICE_ACCOUNT belum dipasang di Environment Variables Vercel untuk proyek ini.' };
  }

  // Bersihkan spasi non-breaking (\u00A0) & karakter tak terlihat bawaan salinan dari aplikasi Catatan HP
  let cleaned = raw
    .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .trim();

  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  // Cara 1: JSON.parse normal setelah sanitasi spasi \u00A0
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && parsed.private_key && parsed.client_email) {
      parsed.private_key = normalizePrivateKey(parsed.private_key);
      parsed.client_email = String(parsed.client_email).replace(/\s+/g, '').trim();
      return { sa: parsed, reason: '' };
    }
  } catch (e1) {
    // Cara 2 (Cadangan): Ekstrak langsung client_email & private_key jika ada baris terpotong / enter di dalam string
    try {
      const emailMatch = cleaned.match(/"client_email"\s*:\s*"([^"]+)"/);
      const keyMatch = cleaned.match(/"private_key"\s*:\s*"([\s\S]*?-----END PRIVATE KEY-----[^"]*)"/);
      if (emailMatch && emailMatch[1] && keyMatch && keyMatch[1]) {
        return {
          sa: {
            client_email: emailMatch[1].replace(/\s+/g, '').trim(),
            private_key: normalizePrivateKey(keyMatch[1])
          },
          reason: ''
        };
      }
      return { sa: null, reason: 'Format JSON di FIREBASE_SERVICE_ACCOUNT rusak/tidak valid: ' + (e1.message || '') };
    } catch (e2) {
      return { sa: null, reason: 'Format JSON di FIREBASE_SERVICE_ACCOUNT rusak/tidak valid: ' + (e1.message || '') };
    }
  }

  return { sa: null, reason: 'Isi FIREBASE_SERVICE_ACCOUNT tidak memiliki private_key atau client_email.' };
}

async function getGoogleAccessToken(sa, forceRefresh = false) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (!forceRefresh && cachedAccessToken.token && cachedAccessToken.expiresAt > nowSec + 120) {
    return cachedAccessToken.token;
  }
  if (!forceRefresh && inFlightAccessTokenPromise) {
    return await inFlightAccessTokenPromise;
  }

  const promise = (async () => {
    try {
      const iat = Math.floor(Date.now() / 1000);
      const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const payload = base64UrlEncode(JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
        aud: 'https://oauth2.googleapis.com/token',
        iat,
        exp: iat + 3600
      }));

      const unsigned = `${header}.${payload}`;
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(unsigned);
      signer.end();
      const signature = base64UrlEncode(signer.sign(sa.private_key));
      const assertion = `${unsigned}.${signature}`;

      const resp = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(assertion)}`
      });

      if (!resp.ok) {
        const errTxt = await resp.text().catch(() => '');
        throw new Error('OAuth2 token gagal: ' + errTxt.slice(0, 220));
      }

      const data = await resp.json();
      cachedAccessToken = {
        token: data.access_token,
        expiresAt: iat + (parseInt(data.expires_in, 10) || 3500)
      };
      return data.access_token;
    } finally {
      inFlightAccessTokenPromise = null;
    }
  })();

  inFlightAccessTokenPromise = promise;
  return await promise;
}

function toSafeKey(str) {
  return String(str || '').trim().replace(/\./g, '_').replace(/[#$[\]/]/g, '_');
}

async function sendSingleFcm(accessToken, deviceToken, { title, body, url, orderId, tag }) {
  const clickLink = String(url || '/').trim() || '/';
  const payload = {
    message: {
      token: deviceToken,
      data: {
        title: String(title || 'NEXT LEVEL').slice(0, 120),
        body: String(body || 'Ada pembaruan baru di NEXT LEVEL').slice(0, 240),
        url: clickLink,
        orderId: String(orderId || ''),
        tag: String(tag || orderId || ('nl-' + Date.now()))
      },
      webpush: {
        headers: {
          Urgency: 'high',
          TTL: '1800'
        }
      }
    }
  };

  const resp = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  if (resp.ok) return { ok: true };
  const errJson = await resp.json().catch(() => ({}));
  const errCode = errJson?.error?.details?.[0]?.errorCode || errJson?.error?.status || '';
  return {
    ok: false,
    unregistered: errCode === 'UNREGISTERED' || resp.status === 404,
    error: errJson?.error?.message || `HTTP ${resp.status}`
  };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { sa, reason } = parseServiceAccount();

  if (req.method === 'GET') {
    const wantTestAuth = String((req.query && req.query.testAuth) || '') === '1';
    if (!sa || !wantTestAuth) {
      return res.status(200).json({
        ok: !!sa,
        configured: !!sa,
        clientEmail: sa ? sa.client_email : null,
        error: sa ? '' : reason
      });
    }
    try {
      const accessToken = await getGoogleAccessToken(sa, true);
      const dbTestResp = await fetch(`${FIREBASE_DB_URL}/nela_assistant/config.json?shallow=true`, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      return res.status(200).json({
        ok: dbTestResp.ok,
        configured: true,
        oauthOk: !!accessToken,
        dbReadOk: dbTestResp.ok,
        dbStatus: dbTestResp.status,
        clientEmail: sa.client_email,
        error: dbTestResp.ok ? '' : `Firebase DB HTTP ${dbTestResp.status}`
      });
    } catch (e) {
      return res.status(200).json({
        ok: false,
        configured: true,
        oauthOk: false,
        dbReadOk: false,
        clientEmail: sa.client_email,
        error: e.message || 'Gagal verifikasi OAuth2 / Firebase DB'
      });
    }
  }

  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

  if (!sa) {
    return res.status(200).json({
      ok: false,
      configured: false,
      error: reason
    });
  }

  try {
    let body = req.body || {};
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (e) { body = {}; }
    }
    const targetType = String(body.targetType || '').trim().toLowerCase();
    const targetId = toSafeKey(body.targetId || '');
    const directToken = String(body.directToken || '').trim();
    const title = String(body.title || 'NEXT LEVEL').trim();
    const msgBody = String(body.body || 'Ada pembaruan baru').trim();
    const url = String(body.url || '/').trim();
    const orderId = String(body.orderId || '').trim();
    const tag = String(body.tag || orderId || ('nl-' + Date.now())).trim();

    const accessToken = await getGoogleAccessToken(sa);

    if (directToken) {
      const r = await sendSingleFcm(accessToken, directToken, { title, body: msgBody, url, orderId, tag });
      return res.status(200).json({ ok: r.ok, sent: r.ok ? 1 : 0, error: r.error || '' });
    }

    if (!targetType || !targetId) {
      return res.status(400).json({ ok: false, error: 'targetType dan targetId wajib diisi' });
    }

    const dbPath = `fcm_tokens/${encodeURIComponent(targetType)}/${encodeURIComponent(targetId)}`;
    let tokResp = await fetch(`${FIREBASE_DB_URL}/${dbPath}.json`, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (tokResp.status === 401) {
      const freshToken = await getGoogleAccessToken(sa, true);
      tokResp = await fetch(`${FIREBASE_DB_URL}/${dbPath}.json`, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${freshToken}` }
      });
    }
    const tokMap = tokResp.ok ? await tokResp.json() : null;

    if (!tokMap || typeof tokMap !== 'object') {
      return res.status(200).json({ ok: true, sent: 0, info: 'Belum ada token FCM terdaftar untuk penerima ini (' + dbPath + ')' });
    }

    const entries = Object.entries(tokMap).filter(([, v]) => v && v.token);
    let sent = 0;
    const staleKeys = [];
    const errors = [];

    await Promise.all(entries.map(async ([k, v]) => {
      const r = await sendSingleFcm(accessToken, v.token, { title, body: msgBody, url, orderId, tag });
      if (r.ok) sent++;
      else {
        errors.push(r.error);
        if (r.unregistered) staleKeys.push(k);
      }
    }));

    await Promise.all(staleKeys.map((k) =>
      fetch(`${FIREBASE_DB_URL}/${dbPath}/${encodeURIComponent(k)}.json`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` }
      }).catch(() => null)
    ));

    return res.status(200).json({ ok: true, sent, totalDevices: entries.length, cleaned: staleKeys.length, errors });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'Gagal mengirim push notification' });
  }
}
