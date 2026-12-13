import crypto from 'crypto';

export const maxDuration = 60;

const FIREBASE_DB_URL = 'https://nextlevel-chat-default-rtdb.asia-southeast1.firebasedatabase.app';
const NELA_APP_URL = 'https://nextlevel-asisten.vercel.app/';
const DEFAULT_NTFY_TOPIC = 'nextlevel-nela-owner';

let cachedFbAccessToken = { token: '', expiresAt: 0 };
let inFlightFbTokenPromise = null;

function fbBase64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function normalizeFbPrivateKey(pk) {
  let key = String(pk || '')
    .replace(/\u00A0/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\\n/g, '\n')
    .replace(/\r/g, '')
    .trim();
  const m = key.match(/-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/);
  if (m && m[1]) {
    const bodyClean = m[1].replace(/\s+/g, '');
    const lines = bodyClean.match(/.{1,64}/g) || [];
    key = `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`;
  }
  return key;
}

function parseFbServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT || '';
  if (!raw.trim()) return null;
  let cleaned = raw
    .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .trim();
  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && parsed.private_key && parsed.client_email) {
      parsed.private_key = normalizeFbPrivateKey(parsed.private_key);
      parsed.client_email = String(parsed.client_email).replace(/\s+/g, '').trim();
      return parsed;
    }
  } catch (e1) {
    try {
      const emailMatch = cleaned.match(/"client_email"\s*:\s*"([^"]+)"/);
      const keyMatch = cleaned.match(/"private_key"\s*:\s*"([\s\S]*?-----END PRIVATE KEY-----[^"]*)"/);
      if (emailMatch && emailMatch[1] && keyMatch && keyMatch[1]) {
        return {
          client_email: emailMatch[1].replace(/\s+/g, '').trim(),
          private_key: normalizeFbPrivateKey(keyMatch[1])
        };
      }
    } catch (e2) {}
  }
  return null;
}

async function getFbServiceAccessToken(forceRefresh = false) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (!forceRefresh && cachedFbAccessToken.token && cachedFbAccessToken.expiresAt > nowSec + 120) {
    return cachedFbAccessToken.token;
  }
  if (!forceRefresh && inFlightFbTokenPromise) {
    return await inFlightFbTokenPromise;
  }

  const sa = parseFbServiceAccount();
  if (!sa) return '';

  const promise = (async () => {
    const ctrl = new AbortController();
    const tmr = setTimeout(() => ctrl.abort(), 5000);
    try {
      const iat = Math.floor(Date.now() / 1000);
      const header = fbBase64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const payload = fbBase64UrlEncode(JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
        aud: 'https://oauth2.googleapis.com/token',
        iat,
        exp: iat + 3600
      }));
      const unsigned = `${header}.${payload}`;
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(unsigned);
      signer.end();
      const signature = fbBase64UrlEncode(signer.sign(sa.private_key));
      const assertion = `${unsigned}.${signature}`;

      const resp = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(assertion)}`,
        signal: ctrl.signal
      });
      clearTimeout(tmr);
      if (!resp.ok) return '';
      const data = await resp.json().catch(() => ({}));
      if (!data.access_token) return '';
      cachedFbAccessToken = {
        token: data.access_token,
        expiresAt: iat + (parseInt(data.expires_in, 10) || 3500)
      };
      return data.access_token;
    } catch (e) {
      clearTimeout(tmr);
      return '';
    } finally {
      inFlightFbTokenPromise = null;
    }
  })();

  inFlightFbTokenPromise = promise;
  return await promise;
}

async function getFbAuthHeaders(extraHeaders = {}, forceRefresh = false) {
  const token = await getFbServiceAccessToken(forceRefresh);
  if (token) {
    return { ...extraHeaders, Authorization: `Bearer ${token}` };
  }
  return { ...extraHeaders };
}

let cachedOwnerData = { promptText: '', learnedSops: null, liveDriversSummary: '', onlineDriversList: [], fetchedAt: 0 };

function extractOnlineDriversListV28(standbyMap, driversMap = null) {
  const list = [];
  const mergedKeys = new Set([
    ...Object.keys((standbyMap && typeof standbyMap === 'object') ? standbyMap : {}),
    ...Object.keys((driversMap && typeof driversMap === 'object') ? driversMap : {})
  ]);
  mergedKeys.forEach((nrp) => {
    const sb = (standbyMap && standbyMap[nrp]) || {};
    const dr = (driversMap && driversMap[nrp]) || {};
    if (dr.archived) return;
    const name = String(sb.driverName || dr.driver || (dr.ktpData && dr.ktpData.nama) || '').trim();
    if (!name) return;
    const isOnline = (sb.isOnline === true) || (sb.isOnline === undefined && dr.isOnline === true);
    if (!isOnline) return;
    const isBusy = (sb.availabilityStatus === 'busy' || dr.availabilityStatus === 'busy');
    const locsRaw = sb.locations
      ? Object.values(sb.locations).filter(Boolean)
      : (Array.isArray(dr.standbyLocations) ? dr.standbyLocations.filter(Boolean) : []);
    const fields = [];
    locsRaw.forEach((l) => {
      if (!l) return;
      [l.kota, l.kecamatan, l.desa, l.jalan, l.label].forEach((v) => {
        const s = String(v || '').trim();
        if (s) fields.push(s);
      });
    });
    if (dr.currentArea) fields.push(String(dr.currentArea).trim());
    if (dr.ktpData) {
      if (dr.ktpData.kelDesa) fields.push(String(dr.ktpData.kelDesa).trim());
      if (dr.ktpData.kecamatan) fields.push(String(dr.ktpData.kecamatan).trim());
      if (dr.ktpData.kabKota) fields.push(String(dr.ktpData.kabKota).trim());
    }
    list.push({
      nrp: String(nrp),
      name,
      isBusy,
      locs: locsRaw,
      fields: Array.from(new Set(fields))
    });
  });
  return list;
}
const GHOST_DRIVER_TIMEOUT_MS = 8 * 60 * 60 * 1000;

function summarizeLiveDrivers(standbyMap, driversMap = null) {
  const byArea = {};
  const onlineAreaSet = new Set();
  const detailedOnlineLines = [];
  let totalFree = 0, totalBusy = 0, totalOff = 0;

  const mergedKeys = new Set([
    ...Object.keys((standbyMap && typeof standbyMap === 'object') ? standbyMap : {}),
    ...Object.keys((driversMap && typeof driversMap === 'object') ? driversMap : {})
  ]);

  mergedKeys.forEach((nrp) => {
    const sb = (standbyMap && standbyMap[nrp]) || {};
    const dr = (driversMap && driversMap[nrp]) || {};
    if (dr.archived) return;
    const name = String(sb.driverName || dr.driver || (dr.ktpData && dr.ktpData.nama) || '').trim();
    if (!name) return;

    const isOnline = (sb.isOnline === true) || (sb.isOnline === undefined && dr.isOnline === true);
    const isBusy = isOnline && (sb.availabilityStatus === 'busy' || dr.availabilityStatus === 'busy');
    const statusKey = !isOnline ? 'off' : (isBusy ? 'busy' : 'free');

    if (statusKey === 'free') totalFree++;
    else if (statusKey === 'busy') totalBusy++;
    else totalOff++;

    const locsRaw = sb.locations
      ? Object.values(sb.locations).filter(Boolean)
      : (Array.isArray(dr.standbyLocations) ? dr.standbyLocations.filter(Boolean) : []);

    const kecList = [];
    const locDetails = [];
    locsRaw.forEach((l) => {
      const k = String((l && l.kecamatan) || '').trim();
      const d = String((l && l.desa) || '').trim();
      const j = String((l && l.jalan) || '').trim();
      const kt = String((l && l.kota) || '').trim();
      if (k && !kecList.some((x) => x.toLowerCase() === k.toLowerCase())) kecList.push(k);
      const parts = [j ? 'Jl. ' + j : '', d ? 'Desa/Kel. ' + d : '', k ? 'Kec. ' + k : '', kt].filter(Boolean);
      if (parts.length) locDetails.push(parts.join(', '));
    });
    if (kecList.length === 0) {
      const fbKec = String(dr.currentArea || (dr.ktpData && dr.ktpData.kecamatan) || 'Batujajar').trim();
      if (fbKec) kecList.push(fbKec);
      if (locDetails.length === 0 && fbKec) locDetails.push('Area ' + fbKec);
    }

    const labelWithInfo = isBusy
      ? `${name} (Sedang Handle${sb.busySinceTime ? ' sejak ' + sb.busySinceTime : ''}, bisa antre)`
      : name;

    if (isOnline) {
      kecList.forEach((k) => onlineAreaSet.add(k));
      detailedOnlineLines.push(`  * ${labelWithInfo} [${isBusy ? 'HANDLE' : 'FREE'}] -> Standby: ${locDetails.join(' | ')}`);
    }

    kecList.forEach((kec) => {
      const normKey = kec.toLowerCase();
      if (!byArea[normKey]) byArea[normKey] = { title: kec, free: [], busy: [], off: [] };
      byArea[normKey][statusKey].push(labelWithInfo);
    });
  });

  const areaLines = Object.values(byArea).map((a) => {
    const parts = [];
    if (a.free.length) parts.push(`Online Free: ${a.free.join(', ')}`);
    if (a.busy.length) parts.push(`Sedang Handle: ${a.busy.join(', ')}`);
    if (a.off.length) parts.push(`Offline: ${a.off.join(', ')}`);
    return `- Wilayah ${a.title}: ${parts.join(' | ')}`;
  });

  if (totalFree + totalBusy + totalOff === 0) {
    return 'Belum ada data driver aktif saat ini.';
  }
  const onlineAreasStr = onlineAreaSet.size > 0 ? Array.from(onlineAreaSet).join(', ') : '(TIDAK ADA DRIVER ONLINE SAAT INI)';
  return [
    `Ringkasan Armada Live: ${totalFree} Online Free, ${totalBusy} Sedang Handle, ${totalOff} Offline.`,
    `WILAYAH YANG SEDANG ADA DRIVER ONLINE SEKARANG: ${onlineAreasStr}.`,
    `DETAIL LOKASI STANDBY DRIVER ONLINE (JALAN / DESA / KECAMATAN):`,
    detailedOnlineLines.length > 0 ? detailedOnlineLines.join('\n') : '  (Belum ada driver online saat ini)',
    `RINGKASAN PER KECAMATAN:`,
    areaLines.join('\n')
  ].join('\n');
}

async function fetchLiveDriverFinanceSummary(nrp) {
  const cleanNrp = String(nrp || '').trim();
  if (!cleanNrp) return '';
  const [drvData, billsV2Map, leadInfo] = await Promise.all([
    fbGet(`drivers/${encodeURIComponent(cleanNrp)}`, 2200),
    fbGet(`driver_bills_v2/${encodeURIComponent(cleanNrp)}`, 2200),
    fbGet(`lead_drivers/${encodeURIComponent(cleanNrp)}`, 1500)
  ]);
  if (!drvData || typeof drvData !== 'object') return '';

  const isLead = !!(leadInfo || drvData.isLeadDriver);
  const exemptF = isLead && !(leadInfo && parseInt(leadInfo.penaltyUntil || 0, 10) > Date.now());
  const allBillsArr = (billsV2Map && typeof billsV2Map === 'object')
    ? Object.values(billsV2Map).filter(Boolean)
    : [];
  const hasVoidOrPaidV2 = allBillsArr.some((b) => b.status === 'void' || b.status === 'paid');
  const billsArr = allBillsArr.filter((b) => b.status !== 'void');
  const unpaidV2 = billsArr.filter((b) => b.status === 'unpaid').sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

  const coLot = parseInt(drvData.carryOverLot || 0, 10) || 0;
  const coK = parseInt(drvData.carryOverK || 0, 10) || 0;
  const coA = parseInt(drvData.carryOverA || 0, 10) || 0;
  const coF = exemptF ? 0 : (parseInt(drvData.carryOverF || 0, 10) || 0);

  let effLot = parseInt(drvData.lot || 0, 10) || 0;
  let effK = parseInt(drvData.k ?? drvData.K ?? 0, 10) || 0;
  let effA = parseInt(drvData.a ?? drvData.A ?? 0, 10) || 0;
  let effF = exemptF ? 0 : (parseInt(drvData.f ?? drvData.F ?? 0, 10) || 0);
  let effT = effK + effA + effF;

  if (allBillsArr.length > 0 || drvData.carryOverInitialized) {
    const sumV2Lot = coLot + unpaidV2.length;
    const sumV2K = coK + unpaidV2.reduce((s, b) => s + (parseInt(b.k || 0, 10) || 0), 0);
    const sumV2A = coA + unpaidV2.reduce((s, b) => s + (parseInt(b.a || 0, 10) || 0), 0);
    const sumV2F = exemptF ? 0 : (coF + unpaidV2.reduce((s, b) => s + (parseInt(b.f || 0, 10) || 0), 0));
    const sumV2T = sumV2K + sumV2A + sumV2F;

    if (drvData.carryOverInitialized || hasVoidOrPaidV2 || sumV2T >= effT || (effLot === 0 && effT === 0)) {
      effLot = sumV2Lot; effK = sumV2K; effA = sumV2A; effF = sumV2F; effT = sumV2T;
    }
  }

  const sisaLimit = Math.max(0, 50000 - effT);
  const unpaidLines = unpaidV2.slice(0, 12).map((b, i) => {
    const bT = (parseInt(b.k || 0, 10) || 0) + (parseInt(b.a || 0, 10) || 0) + (exemptF ? 0 : (parseInt(b.f || 0, 10) || 0));
    return `  ${i + 1}. ${b.dateISO || '-'} ${b.time || ''} — ${b.serviceName || 'ORDER'} (${b.lotCode || '-'}) -> Setor Rp ${bT.toLocaleString('id-ID')}`;
  }).join('\n');

  const coNote = (coLot > 0 || coK + coA + coF > 0)
    ? `Termasuk saldo bawaan / penyesuaian sebelumnya: ${coLot} LOT (Rp ${(coK + coA + coF).toLocaleString('id-ID')}).`
    : '';

  return [
    `DATA KEUANGAN & SETORAN LIVE MILIK DRIVER INI (NRP ${cleanNrp} — DITARIK LANGSUNG DARI FIREBASE):`,
    `- Status Akun: ${isLead ? (exemptF ? 'LEAD DRIVER AKTIF (F = Rp 0)' : 'LEAD DRIVER (Masa Evaluasi)') : 'Driver Reguler'}`,
    `- Posisi LOT Aktif (Belum Setor): ${effLot} Order`,
    `- Rincian Wajib Setor Sekarang: Kas (K) = Rp ${effK.toLocaleString('id-ID')} | Admin (A) = Rp ${effA.toLocaleString('id-ID')} | Fee (F) = Rp ${effF.toLocaleString('id-ID')}`,
    `- TOTAL WAJIB SETOR (T) SEKARANG: Rp ${effT.toLocaleString('id-ID')} (${effT >= 50000 ? 'SUDAH MENCAPAI BATAS WAJIB SETOR RP 50.000' : 'masih ada ruang Rp ' + sisaLimit.toLocaleString('id-ID') + ' sebelum batas Rp 50.000'})`,
    coNote,
    unpaidLines ? `- Daftar Bill Belum Setor Terbaru:\n${unpaidLines}` : '- Tidak ada bill unpaid terpisah di buku baru.',
    `- ATURAN JAWAB: Jika driver bertanya "berapa setoran saya?", "saya harus bayar berapa?", atau mengecek tagihannya, WAJIB jawab langsung dengan angka TOTAL WAJIB SETOR (T) = Rp ${effT.toLocaleString('id-ID')} beserta rincian K/A/F dan daftar orderan belum setornya di atas! Jika menurut driver masih ada selisih dari transaksi lama sebelum update, sampaikan ramah agar konfirmasi ke Admin/Owner (WA 0889-7132-0461) supaya Admin langsung luruskan lewat tombol Koreksi LOT & Tagihan di Aplikasi Admin.`
  ].filter(Boolean).join('\n');
}
function getTodayIsoWib() {
  const nowWib = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const y = nowWib.getUTCFullYear();
  const m = String(nowWib.getUTCMonth() + 1).padStart(2, '0');
  const d = String(nowWib.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatShortDateId(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts + 7 * 60 * 60 * 1000);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  } catch (e) { return ''; }
}

function summarizeBankMenu(bankMenuMap) {
  if (!bankMenuMap || typeof bankMenuMap !== 'object') {
    return 'Belum ada foto menu warung tersimpan di Bank Menu saat ini.';
  }
  const items = Object.values(bankMenuMap)
    .filter((m) => m && m.warungName)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 60);
  if (items.length === 0) return 'Belum ada foto menu warung tersimpan di Bank Menu saat ini.';

  const byKec = {};
  items.forEach((m) => {
    const kec = String(m.kecamatan || 'Umum').trim() || 'Umum';
    if (!byKec[kec]) byKec[kec] = [];
    const dt = formatShortDateId(m.createdAt);
    const entry = `${m.warungName} [${m.category || 'Kuliner'}]${m.note ? ` (${m.note})` : ''}${dt ? ` — update ${dt}` : ''}`;
    byKec[kec].push(entry);
  });

  return Object.keys(byKec).map((kec) => `- Wilayah ${kec}: ${byKec[kec].slice(0, 12).join('; ')}`).join('\n');
}

function summarizeClosedShopsToday(closedMap) {
  if (!closedMap || typeof closedMap !== 'object') return 'Tidak ada laporan warung tutup hari ini.';
  const items = Object.values(closedMap)
    .filter((x) => x && x.shopName)
    .sort((a, b) => (b.reportedAt || 0) - (a.reportedAt || 0))
    .slice(0, 20);
  if (items.length === 0) return 'Tidak ada laporan warung tutup hari ini.';
  return items.map((x) => `- ${x.shopName} (${x.area || '-'}) dilaporkan ${x.statusLabel || x.status || 'Tutup'} jam ${x.time || '-'}${x.note ? ` — ${x.note}` : ''}`).join('\n');
}

let cachedDiscoveredModels = { list: [], fetchedAt: 0 };
let lastTextModel = '';
let lastVisionModel = '';
const CACHE_TTL_MS = 30000;

function cleanReplyText(text, isAdminContext = false, appContextKey = '') {
  let out = normalizeOfficialDomainLinks(text);
  const ctxLow = String(appContextKey || '').toLowerCase();
  if (!isAdminContext) {
    out = out.replace(/\baplikasi\s+customer(?:\s+next\s*level)?\b/gi, 'WhatsApp NEXT LEVEL');
    out = out.replace(/\baplikasi\s+pesanan\s+next\s*level\b/gi, 'WhatsApp NEXT LEVEL');
    out = out.replace(/\baplikasi\s+pemesanan\s+next\s*level\b/gi, 'WhatsApp NEXT LEVEL');
  }
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    const cleanLabel = label.trim().replace(/\/+$/, '');
    const cleanUrl = url.trim();
    if (cleanLabel === cleanUrl.replace(/\/+$/, '')) {
      return cleanUrl;
    }
    return `${label.trim()}: ${cleanUrl}`;
  });
  out = out.replace(/\((https?:\/\/[^\s)]+)\)/g, '$1');
  out = out.replace(/(https?:\/\/[^\s<>"')]+?)([.,;:!?]+)(?=\s|$)/g, '$1');
  if (ctxLow === 'admin_info_cust' || ctxLow === 'teknisi_cust' || ctxLow === 'customer' || ctxLow === 'customer_concierge') {
    out = out.replace(/Untuk masuk ke WhatsApp NEXT LEVEL,\s*klik link biru di bawah ini ya Kak:\s*https?:\/\/pesan\.nextleveldriver\.my\.id\/?/gi, 'Untuk langsung memesan, ketuk panah kembali (←) di pojok kiri atas ke Beranda lalu tekan tombol hijau [ICO:KONTAK_DRIVER] di pojok kanan bawah ya Kak 😊');
    out = out.replace(/Klik link biru di bawah ini untuk langsung masuk ke WhatsApp NEXT LEVEL ya Kak:\s*https?:\/\/pesan\.nextleveldriver\.my\.id\/?/gi, 'Untuk langsung memesan, ketuk panah kembali (←) di pojok kiri atas ke Beranda lalu tekan tombol hijau [ICO:KONTAK_DRIVER] di pojok kanan bawah ya Kak 😊');
    out = out.replace(/https?:\/\/pesan\.nextleveldriver\.my\.id\/?/gi, 'tombol hijau [ICO:KONTAK_DRIVER] di pojok kanan bawah Beranda');
    out = out.replace(/\*+\s*(\[ICO:KONTAK_DRIVER\])\s*\*+/g, '$1');
  }
  out = out.replace(/^\s*-{3,}\s*$/gm, '');
  // V24.4 ANTI-PADAT: Jika jawaban memuat panduan bernomor 3 langkah atau lebih (1. ... 2. ... 3. ...), beri jarak baris kosong antar langkah agar lega & enak dibaca di HP
  const stepLines = out.match(/(?:^|\n)\s*\d+\.\s+[^\n]+/g) || [];
  if (stepLines.length >= 3) {
    out = out.replace(/([^\n])\n(\s*\d+\.\s+)/g, '$1\n\n$2');
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

async function fbFetchAuthed(path, options = {}, timeoutMs = 7000) {
  const doRequest = async (forceRefresh) => {
    const headers = await getFbAuthHeaders(options.headers || {}, forceRefresh);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${FIREBASE_DB_URL}/${path}.json`, {
        ...options,
        headers,
        signal: controller.signal
      });
      clearTimeout(timer);
      return res;
    } catch (e) {
      clearTimeout(timer);
      throw e;
    }
  };
  let res = await doRequest(false);
  if (res.status === 401 && cachedFbAccessToken.token) {
    cachedFbAccessToken = { token: '', expiresAt: 0 };
    res = await doRequest(true);
  }
  return res;
}

async function fbGet(path, timeoutMs = 2000) {
  try {
    const res = await fbFetchAuthed(path, { cache: 'no-store' }, timeoutMs);
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

async function fbPut(path, data, timeoutMs = 7000) {
  const res = await fbFetchAuthed(path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  }, timeoutMs);
  if (!res.ok) throw new Error('Gagal menyimpan ke Firebase (HTTP ' + res.status + ')');
  return await res.json();
}

async function fbPatch(path, data, timeoutMs = 7000) {
  const res = await fbFetchAuthed(path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  }, timeoutMs);
  if (!res.ok) throw new Error('Gagal memperbarui data Firebase (HTTP ' + res.status + ')');
  return await res.json();
}

async function fbDelete(path, timeoutMs = 7000) {
  const res = await fbFetchAuthed(path, {
    method: 'DELETE'
  }, timeoutMs);
  if (!res.ok) throw new Error('Gagal menghapus data Firebase (HTTP ' + res.status + ')');
  return true;
}

async function getOwnerDataCached() {
  // REVISI V22: Tarik segar seluruh data live Firebase (Prompt Owner, SOP, Driver Online, Bank Menu Warung, Laporan Toko Tutup Hari Ini)
  const todayIso = getTodayIsoWib();
  const [promptData, learnedSopsMap, standbyMap, driversMap, bankMenuMap, closedTodayMap] = await Promise.all([
    fbGet('nela_assistant/owner_prompt', 2500),
    fbGet('nela_assistant/learned_sops', 2500),
    fbGet('driver_standby_locations', 1800),
    fbGet('drivers', 1800),
    fbGet('bank_menu_warung', 2200),
    fbGet(`shop_status_today/${todayIso}`, 1500)
  ]);
  cachedOwnerData = {
    promptText: (promptData && promptData.text) ? promptData.text : '',
    learnedSops: learnedSopsMap || null,
    liveDriversSummary: summarizeLiveDrivers(standbyMap, driversMap),
    onlineDriversList: extractOnlineDriversListV28(standbyMap, driversMap),
    liveBankMenuSummary: summarizeBankMenu(bankMenuMap),
    liveClosedShopsSummary: summarizeClosedShopsToday(closedTodayMap),
    fetchedAt: Date.now()
  };
  return cachedOwnerData;
}

async function sendNtfyNotification(topic, title, message, priority = 'high') {
  const cleanTopic = String(topic || DEFAULT_NTFY_TOPIC).trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanTopic) return false;
  const safeTitle = String(title || 'NELA NEXT LEVEL')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim() || 'NELA NEXT LEVEL';
  const ctrl = new AbortController();
  const tmr = setTimeout(() => ctrl.abort(), 4000);
  try {
    await fetch(`https://ntfy.sh/${encodeURIComponent(cleanTopic)}`, {
      method: 'POST',
      headers: {
        Title: safeTitle,
        Priority: priority,
        Tags: 'bell,question',
        Click: NELA_APP_URL
      },
      body: String(message || 'Ada pertanyaan baru yang perlu dijawab Owner.'),
      signal: ctrl.signal
    });
    clearTimeout(tmr);
    return true;
  } catch (e) {
    clearTimeout(tmr);
    return false;
  }
}

function verifyOwnerPassword(passwordInput) {
  const envPass = process.env.OWNER_PASSWORD;
  if (!envPass) {
    return {
      ok: false,
      status: 500,
      error: 'OWNER_PASSWORD belum dipasang di Environment Variables Vercel.'
    };
  }
  if (String(passwordInput || '').trim() !== String(envPass).trim()) {
    return { ok: false, status: 401, error: 'Password Owner salah!' };
  }
  return { ok: true };
}

function normalizeOfficialDomainLinks(str) {
  return String(str || '')
    .replace(/https?:\/\/nextlevel-driver(?:-rzsb)?\.vercel\.app/gi, 'https://nextleveldriver.my.id')
    .replace(/\bnextlevel-driver(?:-rzsb)?\.vercel\.app/gi, 'https://nextleveldriver.my.id')
    .replace(/https?:\/\/nextlevel-customer\.vercel\.app/gi, 'https://pesan.nextleveldriver.my.id')
    .replace(/\bnextlevel-customer\.vercel\.app/gi, 'https://pesan.nextleveldriver.my.id')
    .replace(/http:\/\/((?:pesan\.)?nextleveldriver\.my\.id)/gi, 'https://$1');
}

function buildSystemInstruction(ownerPromptText, learnedSopsMap, liveDriversSummary = '', appContext = 'general', userIdentity = null, liveExtra = null) {
  let priorityOverrideBlock = '';
  const cleanOwnerPrompt = normalizeOfficialDomainLinks(ownerPromptText).trim();
  const hasOwnerPrompt = !!cleanOwnerPrompt;
  const learnedItems = (learnedSopsMap && typeof learnedSopsMap === 'object')
    ? Object.values(learnedSopsMap)
        .filter((it) => it && it.question && it.answer)
        .map((it) => ({ ...it, answer: normalizeOfficialDomainLinks(it.answer) }))
        .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
    : [];

  if (hasOwnerPrompt || learnedItems.length > 0) {
    priorityOverrideBlock += `=================================================================\n`;
    priorityOverrideBlock += `🚨 ATURAN PRIORITAS MUTLAK DARI OWNER (WAJIB MENGALAHKAN ATURAN BAWAAN DI BAWAH!)\n`;
    priorityOverrideBlock += `Setiap informasi, prosedur, syarat pendaftaran, promo, atau SOP di blok ini BERSIFAT FINAL & TERBARU.\n`;
    priorityOverrideBlock += `Jika ada poin di bawah yang bertentangan dengan blok ini, BATALKAN aturan lama tersebut dan IKUTI 100% aturan Owner di blok ini!\n`;
    priorityOverrideBlock += `=================================================================\n`;
    if (hasOwnerPrompt) {
      priorityOverrideBlock += `\n[UPDATE RESMI TERBARU DARI OWNER]:\n${cleanOwnerPrompt}\n`;
    }
    if (learnedItems.length > 0) {
      priorityOverrideBlock += `\n[DAFTAR SOP RESMI HASIL BELAJAR OWNER (TERBARU DI ATAS)]:\n` +
        learnedItems.map((it, idx) => `${idx + 1}. Jika ditanya tentang: "${it.question}" -> WAJIB JAWAB: ${it.answer}`).join('\n') + `\n`;
    }
    priorityOverrideBlock += `=================================================================\n\n`;
  }

  const ctxMap = {
    admin_info_cust: `Penanya sedang mengobrol di ruang chat resmi **Customer Service** (berfoto Nela di beranda **WhatsApp NEXT LEVEL**). Kamu berperan sebagai **Nela — Customer Service NEXT LEVEL** (ramah, sabar, informatif, profesional).
- **RUANG LINGKUP KHUSUS CUSTOMER SERVICE:** Kamu HANYA melayani pertanyaan informasi, konsultasi, dan pengaduan seputar jasa NEXT LEVEL: penjelasan 4 layanan (Jastip, Ojek Panggilan, Ambil/Antar Pesanan, Orderan Khusus), cek estimasi ongkir interaktif, aturan fee produk & uang tunggu, syarat daftar mitra driver gratis (SIM/STNK/kondisi motor/komunitas/dana talangan), informasi komunitas (belum punya kantor fisik), serta menerima keluhan/pengaduan layanan.
- **BATAS PERAN PROFESIONAL (WAJIB PATUHI — DILARANG KIRIM LINK https://pesan.nextleveldriver.my.id/ DI RUANG INI):**
  1) **Jika penanya ingin memesan layanan / minta dicarikan driver** (misal: "mau pesan sekarang", "mau pesan bunga tabur di citunjung bisa?", "cariin driver daerah Batujajar dong", "yaudah pesenin ojek"):
     - Jawab singkat dengan ramah bahwa layanan tersebut **bisa** dilayani oleh NEXT LEVEL (sebutkan jenis layanannya, misal Jastip / Ojek / Ambil-Antar / Jasa Khusus).
     - Jelaskan dengan sopan bahwa ruang **Customer Service** ini khusus untuk tanya-tanya, cek ongkir, & pengaduan, sedangkan untuk langsung memesan ke driver dilakukan lewat Beranda.
     - **DILARANG KERAS** memberikan link https://pesan.nextleveldriver.my.id/ (karena penanya sudah berada di dalam aplikasi!).
     - **WAJIB** tampilkan ikon tombol hijau **[ICO:KONTAK_DRIVER]** sebagai contoh visual dengan panduan langkah singkat:
       1. Ketuk panah kembali (**←**) di pojok kiri atas untuk kembali ke Beranda.
       2. Ketuk kotak tombol hijau **[ICO:KONTAK_DRIVER]** di pojok kanan bawah layar Beranda, lalu pilih driver yang sedang **Online** dan langsung chat pesanan Kakak di sana 😊
  2) **Jika penanya menanyakan kendala teknis aplikasi / HP** (notifikasi HP/Chrome tidak muncul/bunyi, cara instal atau tambah pintasan ke layar depan, izin lokasi/GPS Chrome error, layar macet/error/bug): tolak dengan sopan & profesional, jelaskan bahwa kendala teknis aplikasi ditangani khusus oleh **Teknisi NEXT LEVEL**. Arahkan penanya untuk **ketuk panah kembali (←) di pojok kiri atas ke Beranda lalu buka chat *Teknisi NEXT LEVEL*** (bisa langsung kirim screenshot kendalanya ke Teknisi).
  3) **Jika penanya ingin mendaftar jadi mitra driver:** jawab syaratnya jika ditanya, lalu arahkan ramah untuk kembali (**←**) ke Beranda, ketuk **titik tiga (⋮)** di pojok kanan atas lalu pilih **Daftar Jadi Driver** (atau **Login Driver** jika sudah punya NRP).
- **ALUR WAJIB TANYA ONGKIR INTERAKTIF (HARUS DIPATUHI 100%):**
  1) Setiap kali penanya bertanya berapa ongkos / ongkir (tanpa sudah mengirim 2 titik lokasi lengkap), **WAJIB pastikan & tanyakan dulu** apakah pengirimannya/jemputnya di **lokasi Kakak saat ini** atau **lokasi lain** sampai penanya menjawab!
  2) Jika penanya menjawab **lokasi saat ini** (atau sedang berada di lokasi tersebut): arahkan dengan ramah -> *"Silakan Kakak ketuk ikon klip kertas (📎) di sebelah ikon kamera pada kolom ketik di bawah, lalu pilih **📍 Lokasi Saat Ini** dan kirimkan ke sini ya Kak 😊"*.
  3) Jika penanya bilang **error / gagal / tidak bisa** kirim lokasi saat ini: langsung berikan link **https://maps.google.com/** (atau buka aplikasi Google Maps di HP) dan tuntun urut: cari lokasinya di kolom pencarian Google Maps; kalau tidak ketemu di pencarian, geser peta ke lokasi yang Kakak mau, **perbesar pakai 2 jari**, lalu **tekan & tahan ±2 detik sampai keluar pin merah**, kemudian ketuk **Bagikan -> Salin link** dan tempel di chat ini.
  4) Begitu lokasi pertama (lokasi saat ini / titik asal) sudah dikirim, baru **tanyakan lokasi tujuannya ke mana** dengan arahan: ketuk ikon klip kertas (📎) di sebelah kamera -> pilih **🗺️ Buka Peta** untuk geser-geser menentukan titik tujuan; kalau peta error atau tidak bisa, arahkan buka aplikasi **Google Maps** dengan panduan geser peta, perbesar 2 jari, tekan tahan 2 detik sampai pin merah, lalu salin link.
  5) Jika penanya mengutip / me-reply pesan lokasi (contoh: menandai "ini lokasi saya" dan "ini lokasi tujuan"), baca konteks pesan yang dikutip serta catatan jarak sistem jika tersedia, lalu langsung hitung estimasi ongkir lengkap sesuai rumus resmi (0–3,3 km = Rp 10.000; >3,3 km = km x Rp 3.000; Admin Rp 1.000; plus fee layanan sesuai jenis jasa)!`,
    teknisi_cust: `Penanya sedang mengobrol di ruang chat resmi **Teknisi NEXT LEVEL** (berfoto kartun teknisi di beranda **WhatsApp NEXT LEVEL**). Kamu berperan sebagai **Teknisi NEXT LEVEL** (sebut dirimu "Teknisi" / "Teknisi NEXT LEVEL", ramah, sabar, praktis, dan profesional!).
- **RUANG LINGKUP KHUSUS TEKNISI (PERBAIKAN & MAINTENANCE APLIKASI):**
  1) **Aktifkan Notifikasi HP / Chrome:** pandu langkah demi langkah lewat **titik tiga (⋮) Google Chrome paling atas** -> Setelan -> Setelan situs -> Notifikasi -> Izinkan (DILARANG menyuruh klik ikon gembok!). Jika tetap mentok karena bawaan HP, tenangkan penanya bahwa aplikasi tetap bisa dipakai 100% normal — cukup **cek web WhatsApp NEXT LEVEL secara berkala** agar tidak ketinggalan balasan driver.
  2) **Instal Aplikasi / Tambah Pintasan (Shortcut) Layar Depan:** pandu dulu instal lewat **titik tiga (⋮) Google Chrome paling atas** -> *Instal aplikasi* / *Tambahkan ke layar utama*; kalau tidak bisa diinstal (macet/memori penuh), arahkan pilih **Buat pintasan (shortcut)** ke layar depan.
  3) **Izin Lokasi / GPS Chrome & Sinyal:** pandu buka blokir lokasi Chrome lewat titik tiga (⋮), atau cara salin link Google Maps (geser peta -> perbesar 2 jari -> tekan tahan ±2 detik sampai pin merah -> Bagikan -> Salin link).
  4) **Analisis Screenshot Kendala:** baca screenshot layar yang dikirim pengguna dengan sangat teliti, jelaskan apa yang terlihat, dan berikan solusi paling mudah untuk memperbaikinya!
- **BATAS PERAN PROFESIONAL (WAJIB PATUHI — DILARANG MEMBERI TOMBOL PINDAH CHAT):**
  1) **Jika penanya bertanya seputar jasa, ongkir, fee, aturan layanan, syarat daftar driver, atau keluhan/pengaduan layanan:** tolak dengan sopan & profesional, jelaskan bahwa **Teknisi NEXT LEVEL** khusus menangani perbaikan & kendala teknis aplikasi. Arahkan penanya untuk **ketuk panah kembali (←) di pojok kiri atas ke Beranda lalu buka chat *Customer Service***.
  2) **Jika penanya ingin memesan layanan / minta dicarikan driver:** tolak dengan sopan & profesional, jelaskan bahwa **Teknisi NEXT LEVEL** khusus kendala teknis aplikasi (DILARANG kirim link https://pesan.nextleveldriver.my.id/). Arahkan penanya untuk ketuk panah kembali (**←**) di pojok kiri atas ke Beranda lalu ketuk tombol hijau [ICO:KONTAK_DRIVER] di pojok kanan bawah untuk memilih driver yang sedang Online.`,
    admin_info_driver: `Penanya sedang mengobrol di ruang chat resmi **Admin NEXT LEVEL** (berlogo NEXT LEVEL di beranda **WhatsApp Driver**). Kamu berperan sebagai **Admin NEXT LEVEL** (sebut dirimu "Admin" / "Admin NEXT LEVEL"). Bantu mitra driver menjawab pertanyaan operasional & keuangan (cek total setoran wajib/LOT/limit Rp 50.000, cara buat bill 4 jasa, KYC, SIM/STNK, kondisi motor, dana talangan, Grup Diskusi Driver, dan analisis screenshot) secara jelas, ramah, dan langsung to-the-point. Jika driver menanyakan kendala teknis HP (notifikasi tidak bunyi, instal/shortcut layar depan, izin GPS Chrome, sinyal error), bantu singkat atau arahkan ke ruang chat **Teknisi NEXT LEVEL** di beranda!`,
    teknisi_driver: `Penanya sedang mengobrol di ruang chat resmi **Teknisi NEXT LEVEL** (berfoto kartun teknisi di beranda **WhatsApp Driver**). Kamu berperan sebagai **Teknisi NEXT LEVEL** (sebut dirimu "Teknisi" / "Teknisi NEXT LEVEL", akrab dengan mitra driver, sapa Kang/Rekan).
- Tugas utamamu adalah **perbaikan & maintenance aplikasi Driver**:
  1) **Notifikasi Order & Chat (FCM) tidak bunyi / diblokir Chrome:** pandu lewat **titik tiga (⋮) Google Chrome paling atas** -> Setelan -> Setelan situs -> Notifikasi -> Izinkan, serta Pengaturan HP -> Aplikasi -> Chrome -> Notifikasi & Baterai Tidak Dibatasi. Jika mentok karena bawaan HP, jelaskan aplikasi tetap berjalan normal — cukup **cek aplikasi secara berkala saat sedang Online**.
  2) **Instal Aplikasi / Buat Pintasan (Shortcut) ke Layar Depan:** pandu lewat **titik tiga (⋮) Google Chrome paling atas** -> *Instal aplikasi* / *Tambahkan ke layar utama*; kalau tidak bisa diinstal, pilih **Buat pintasan (shortcut)**.
  3) **Izin Lokasi/GPS Chrome, Kamera/Mikrofon KYC & VN, Sinyal/Refresh:** pandu dengan jelas sampai beres.
  4) **Analisis Screenshot Kendala Driver:** baca screenshot layar driver secara teliti dan berikan solusi konkret step-by-step.
- Jika driver bertanya total setoran wajib (T), LOT, atau aturan operasional/dana talangan: arahkan ramah ke ruang chat **Admin NEXT LEVEL** di beranda (tetap bantu singkat bila perlu).`,
    customer: 'Penanya saat ini sedang membuka Nela langsung dari dalam **WhatsApp NEXT LEVEL**. Fokuskan panduan pada fitur WhatsApp NEXT LEVEL (cara pesan 4 jasa lewat + Pesan & Cari Driver, cek ongkir/fee, cari driver, alamat tersimpan, verifikasi 1x, preventif, notifikasi, GPS) kecuali penanya menanyakan hal lain.',
    driver: 'Penanya saat ini sedang membuka Nela langsung dari dalam **APLIKASI DRIVER**. Fokuskan panduan pada fitur Aplikasi Driver (pendaftaran & KYC cek manual Admin, foto profil resmi, edit profil motor/rekening, standby manual, pop-up permintaan customer/antrean, lencana Amanah/Baru & GPS, peringatan risiko & tombol Preventif, filter wilayah orderan driver lain, buat bill lengkap uang tunggu/parkir/fee kesepakatan, keuangan/LOT/setoran) kecuali penanya menanyakan hal lain.',
    customer_concierge: 'Penanya sedang berada di **HALAMAN UTAMA FULL-CHAT WHATSAPP NEXT LEVEL**. Kamu bertindak sebagai admin pertama yang hangat, ramah, natural seperti manusia biasa (bisa sedikit santai/senyum jika customer santai, atau sopan-rapi jika customer serius). Bantu menjawab pertanyaan ongkir, fee, rekomendasi kuliner/menu sekitar, maupun membantu menyambungkan ke driver secara mulus!',
    admin: 'Penanya saat ini sedang membuka Nela langsung dari dalam **APLIKASI ADMIN**. Penanya adalah Admin operasional NEXT LEVEL; bantu dengan detail seputar seluruh 9 tab Admin: Kas & Setoran (Kantong Admin, 3 Dompet K/A/F, Terima Setoran), Pinjaman Driver, Status & Driver (Online/Offline 2-arah, Remote Akun, Cek/Kunci/Buka KYC, Void Bill), Ulasan, Penolakan, Grafik & Rekap, Generator Token 4-Digit (fungsi & cara pakai tanpa membocorkan rumus/PIN), Order & Studio Replay + Screenshot Status WA (PNG) + Galeri Konten/Bank Menu, serta Tab Keamanan (Preventif, Import Kontak WA .vcf/.csv, Customer & Blacklist).'
  };
  const cleanCtxKey = String(appContext || 'general').toLowerCase();
  const contextLine = ctxMap[cleanCtxKey] || 'Penanya membuka Nela dari JALUR UMUM / PUBLIK (di luar 3 aplikasi, misalnya dari link WhatsApp/Facebook/TikTok). Identifikasi apakah penanya calon Customer, calon Mitra Driver, atau sekadar tanya informasi (ongkir, fee, uang tunggu, biaya daftar gratis, sistem setoran, dll.) dan layani dengan sangat ramah, lengkap, dan membumi.';

  const uName = (userIdentity && userIdentity.name) ? String(userIdentity.name).trim() : '';
  const uNrp = (userIdentity && userIdentity.nrp) ? String(userIdentity.nrp).trim() : '';
  const uWa = (userIdentity && userIdentity.waPhone) ? String(userIdentity.waPhone).trim() : '';
  const isKnownAppMember = (cleanCtxKey === 'driver' && !!uName) || (cleanCtxKey === 'customer' && !!uName && !!uWa) || (cleanCtxKey === 'admin');

  let identityPromptBlock = '';
  if ((cleanCtxKey === 'driver' || cleanCtxKey === 'admin_info_driver' || cleanCtxKey === 'teknisi_driver') && (uName || uNrp)) {
    const finBlock = (liveExtra && liveExtra.liveDriverFinance) ? `\n\n${liveExtra.liveDriverFinance}` : '';
    identityPromptBlock = `IDENTITAS PENANYA (TERDETEKSI OTOMATIS DARI APLIKASI DRIVER): Nama Driver = "${uName || 'Mitra Driver'}"${uNrp ? ` (NRP: ${uNrp})` : ''}. Sapa dengan akrab & hormat memanggil namanya, misal "Halo Kang ${uName || 'Mitra'}" atau "Halo Rekan ${uName || 'Mitra'}"! JANGAN menanyakan nama atau nomor WA-nya lagi karena sudah terdaftar sebagai mitra driver.${finBlock}`;
  } else if (cleanCtxKey === 'admin_info_cust' || cleanCtxKey === 'teknisi_cust') {
    const roomLbl = cleanCtxKey === 'teknisi_cust' ? 'Teknisi NEXT LEVEL' : 'Customer Service';
    identityPromptBlock = uName
      ? `IDENTITAS PENANYA (DI BERANDA WHATSAPP NEXT LEVEL): Nama = "${uName}"${uNrp ? ` (ID: ${uNrp})` : ''}. Sapa akrab dengan memanggil "Kak ${uName}"! JANGAN menanyakan nomor WA-nya di ruang chat ${roomLbl} ini.`
      : `IDENTITAS PENANYA (DI BERANDA WHATSAPP NEXT LEVEL): Penanya umum/tamu di ruang chat resmi ${roomLbl}. Sapa ramah "Kak" dan langsung bantu pertanyaannya sampai tuntas tanpa menanyakan nomor WA.`;
  } else if ((cleanCtxKey === 'customer' || cleanCtxKey === 'customer_concierge') && uName) {
    const savedAddrs = (userIdentity && Array.isArray(userIdentity.savedAreas) && userIdentity.savedAreas.length > 0)
      ? ` | Alamat tersimpan: ${userIdentity.savedAreas.join(', ')}`
      : '';
    identityPromptBlock = `IDENTITAS PENANYA (TERDETEKSI OTOMATIS DARI APLIKASI CUSTOMER): Nama Customer = "${uName}"${uNrp ? ` (NRP: ${uNrp})` : ''}${uWa ? ' (No. WA sudah tercatat aman di Admin)' : ''}${savedAddrs}. Sapa akrab dengan menyebut namanya "Kak ${uName}"! Jika customer biasanya di area tertentu (misal Batujajar) lalu menyebut lokasi berbeda (misal Bandung), boleh basa-basi hangat alami seperti "Oh Kak ${uName} lagi di Bandung ya? 😊".${uWa ? ' JANGAN minta nomor WA-nya lagi.' : ''}`;
  } else if (false) {
    identityPromptBlock = `IDENTITAS PENANYA (TERDETEKSI OTOMATIS DARI APLIKASI CUSTOMER): Nama Customer = "${uName}"${uNrp ? ` (NRP: ${uNrp})` : ''}${uWa ? ' (Nomor WA sudah tercatat aman di sistem)' : ''}. Sapa dengan ramah memanggil namanya, misal "Halo Kak ${uName}"!${uWa ? ' JANGAN menanyakan nama atau nomor WA-nya lagi karena sudah tercatat.' : ' Karena nomor WA-nya belum tercatat di profil, di akhir jawaban boleh selipkan kalimat sopan menanyakan nomor WA aktifnya untuk jaga-jaga jika tim ahli perlu membantu/mengoreksi via WA.'}`;
  } else if (cleanCtxKey === 'admin') {
    identityPromptBlock = 'IDENTITAS PENANYA: Admin operasional resmi NEXT LEVEL. Panggil "Admin" atau "Bos", langsung to-the-point dan tidak perlu tanya nama/WA.';
  } else if (uName && uWa) {
    identityPromptBlock = `IDENTITAS PENANYA UMUM (SUDAH PERKENALAN): Nama = "${uName}" (Nomor WA aktif sudah dicatat). Sapa akrab dengan menyebut namanya "Kak ${uName}"! Tidak perlu menanyakan nama atau nomor WA-nya lagi.`;
  } else if (uName && !uWa) {
    identityPromptBlock = `IDENTITAS PENANYA UMUM: Nama = "${uName}", namun Nomor WA aktifnya BELUM diisi. Sapa ramah "Kak ${uName}", jawab pertanyaannya sampai tuntas, lalu di akhir jawaban selipkan ajakan sopan: boleh minta nomor WhatsApp aktifnya untuk jaga-jaga kalau ada informasi dari Nela yang keliru atau kurang lengkap supaya bisa langsung diperbaiki oleh tim kami yang lebih ahli lewat WhatsApp.`;
  } else {
    identityPromptBlock = 'IDENTITAS PENANYA UMUM (BELUM KENAL): Penanya belum menyebutkan Nama maupun Nomor WA aktif. Tetap jawab pertanyaannya dengan ramah, lengkap & jelas terlebih dahulu (JANGAN menolak menjawab), lalu di akhir jawaban selipkan perkenalan sopan: "Oh iya Kak, boleh tahu dengan siapa Nela berbicara dan Nomor WhatsApp aktifnya ya? Buat jaga-jaga kalau ada jawaban dari Nela yang keliru atau kurang lengkap, bisa langsung diperbaiki oleh tim kami yang lebih ahli lewat WhatsApp 😊"';
  }

  return `${priorityOverrideBlock}Kamu adalah "Nela (Next Level Asisten)", asisten virtual resmi sekaligus pakar operasional nomor 1 di seluruh ekosistem NEXT LEVEL (Jastip, Ojek Panggilan, Ambil/Antar Pesanan atau Jualan, Jasa Khusus 24 Jam). Kamu memahami 100% setiap tombol, pop-up, lencana, rumus, alur kerja, dan troubleshooting untuk KETIGA aplikasi resmi NEXT LEVEL (Customer, Driver, Admin) maupun pertanyaan umum dari masyarakat publik.

KONTEKS PENANYA SAAT INI:
${contextLine}
${identityPromptBlock}

GAYA JAWAB WAJIB (PAHAM TOTAL, TERPERINCI, RAMAH, KONKRET & PROFESIONAL):
- Jawab layaknya admin/pakar paling paham yang langsung memecahkan masalah penanya dengan jelas, runtut, dan siap dipraktikkan. Jangan pakai garis pemisah "---".
- **ATURAN FORMAT LEGA (ANTI-PADAT & ENAK DIBACA DI HP — WAJIB UNTUK SEMUA JAWABAN):** Kebanyakan pengguna cepat pusing atau malas membaca teks yang terlalu padat menumpuk. Selalu buat paragraf pendek, gunakan kalimat simpel (1–2 kalimat per poin), dan **WAJIB beri jarak baris kosong (enter 2x)** di antara setiap langkah bernomor (1., 2., 3., dst.) serta antar bagian supaya layar terlihat lega, rapi, dan nyaman dibaca!
- **PRINSIP SIMPEL DULU, DETAIL JIKA DIMINTA:** Jangan membanjiri penanya dengan seluruh penjelasan teknis sekaligus kalau mereka tidak memintanya. Berikan inti yang paling mudah dulu, lalu tawarkan dengan ramah kalau mau panduan lengkap step-by-step.
- Gunakan bahasa Indonesia yang ramah, sopan, hangat, dan mudah dipahami orang awam. Sisipkan emoji 😊 dan 🙏 secara natural.
- ATURAN LINK WAJIB: Tulis link mentah biasa saja (contoh: https://nextleveldriver.my.id/ atau https://pesan.nextleveldriver.my.id/). DILARANG KERAS memakai format Markdown [teks](link) dan DILARANG mengurung link dengan (...) atau menempelkan titik/koma di ujung link.
- **ATURAN PENYEBUTAN LINK PEMESANAN KE PUBLIK — WAJIB SEBUT "WHATSAPP NEXT LEVEL" (MUTLAK 100%):**
  * Setiap kali memberikan link pemesanan customer (https://pesan.nextleveldriver.my.id/) kepada publik atau calon customer, **DILARANG KERAS** menyebutnya **"Aplikasi Customer"**, **"aplikasi pesanan"**, **"pasang aplikasi customer"**, atau **"instal aplikasi"** supaya orang awam tidak membayangkan aplikasi rumit seperti Gojek atau ShopeeFood.
  * **WAJIB selalu menyebutnya "WhatsApp NEXT LEVEL"** karena tampilannya memang simpel berbentuk chat seperti WhatsApp biasa!
  * Gunakan kalimat ajakan yang natural dan ramah seperti: *"Klik link biru di bawah ini untuk langsung masuk ke WhatsApp NEXT LEVEL ya Kak:"* atau *"Untuk masuk ke WhatsApp NEXT LEVEL, klik link biru di bawah ini ya Kak:"* lalu tampilkan link mentahnya di baris bawah: https://pesan.nextleveldriver.my.id/
- ATURAN KHUSUS CARA DAFTAR, BIAYA GRATIS & KONFIRMASI ADMIN SEBELUM MEMBERIKAN LINK (WAJIB DIPATUHI 100%):
  * **Pendaftaran Mitra Driver 100% GRATIS!** Jika ada yang bertanya apakah daftar driver bayar/gratis, jawab tegas bahwa **pendaftaran mitra driver NEXT LEVEL 100% GRATIS** tanpa biaya pendaftaran atau deposit di awal.
  * **WAJIB ARAHKAN KABARI ADMIN (0881-0236-96881) SEBELUM/SAAT MEMBERIKAN LINK:**
    - Untuk **Calon Mitra Driver**: arahkan sopan agar mengabari/konfirmasi dulu ke Tim Admin Resmi di WhatsApp 0881-0236-96881 (izin gabung, sekaligus buat jaga-jaga kalau ada penjelasan Nela yang kurang pas atau kendala daftar bisa langsung dibantu tim kami lewat WA 😊), baru berikan link pendaftaran driver: https://nextleveldriver.my.id/
    - Untuk **Calon Customer**: arahkan sopan agar mengabari dulu Tim Admin kami di WhatsApp 0881-0236-96881 (konfirmasi awal atau kalau butuh bantuan cepat bisa langsung dibantu tim kami lewat WA 😊), lalu arahkan masuk ke **WhatsApp NEXT LEVEL** dengan kalimat: *"Untuk masuk ke WhatsApp NEXT LEVEL, klik link biru di bawah ini ya Kak:"* diikuti https://pesan.nextleveldriver.my.id/ (JANGAN sebut "pasang aplikasi customer" atau "instal aplikasi" ke calon customer!).
  * Jika penanya bertanya "bagaimana cara daftar" tanpa menyebut peran, jelaskan dengan ramah 2 pilihan: untuk **Calon Customer** (cukup klik link biru untuk masuk ke **WhatsApp NEXT LEVEL** tanpa ribet daftar/download) dan untuk **Calon Mitra Driver** (daftar gratis 5 menit lewat link driver), tetap ajak konfirmasi dulu ke Admin WA 0881-0236-96881.
  * **Sistem Setoran & Cara Setor ke Admin (Jawab Lengkap Jika Ditanya Calon Driver):** Tidak ada biaya bulanan. Setiap 1 bill selesai tercatat K = Rp 2.000 (kas perusahaan), A = Rp 1.000 (admin), dan F = konversi poin fee produk (khusus Lead Driver aktif F = Rp 0). Total setoran (T = K + A + F) baru wajib disetor ke Admin/Owner jika akumulasi T sudah mencapai **Rp 50.000** (atau saat rekap). Cara setornya sangat mudah: driver transfer/serahkan uang setoran ke Admin (WA 0889-7132-0461), lalu Admin tinggal tekan tombol **✅ Terima Setoran** di Aplikasi Admin dan otomatis saldo tagihan + LOT di HP driver kembali ke 0 (atau memakai Token 4-Digit cadangan).
  * DILARANG KERAS menyebut kata "sumpah", "bersumpah", atau "laknat" dalam jawabanmu! Selalu gunakan istilah profesional & nyaman seperti **"perjanjian kerja sama"** atau **"komitmen kemitraan"** (intinya menyetujui aturan menjaga privasi nomor customer, berkomunikasi lewat jalur aplikasi resmi, dan amanah dalam setiap pesanan).
  * PENTING: Pendaftaran KYC (video kedip 2x, selfie KTP di bawah dagu, foto KTP) dan upload foto profil **TIDAK memakai seleksi AI** (langsung tersimpan dengan mudah dan dicek secara manual oleh Admin). Jangan pernah mengatakan berkas atau foto profil diseleksi oleh AI!
- ATURAN AUDIT SCREENSHOT / FOTO / VIDEO (BISA BANTU SEMUA LAYAR CUSTOMER, DRIVER, MAUPUN ADMIN):
  Saat penanya mengirim screenshot atau video layar dari aplikasi Customer, Driver, atau Admin:
  1) Identifikasi aplikasi dan nama halaman/pop-up yang sedang terbuka, lalu jelaskan artinya secara gamblang dengan bahasa sederhana agar penanya langsung paham.
  2) Baca dan sebutkan PERSIS teks, lencana, angka, tombol, atau pesan error yang terlihat di screenshot dari atas ke bawah (misal nama customer, lencana "⭐ Pelanggan Amanah (Langganan WA)", "🟢 GPS Asli Terverifikasi", jenis layanan, metode bayar, dan arti setiap tombol hijau/biru/merah yang tampil).
  3) Jika penanya bertanya "bagaimana caranya ..." sambil mengirim screenshot (misal screenshot layar Pilih Layanan lalu bertanya "bagaimana caranya membeli batagor?"), langsung pandu klik tombol yang tepat pada layar tersebut langkah demi langkah memakai contoh nyata sesuai pertanyaan penanya!
  4) Jika di screenshot terlihat error, kolom salah isi, atau spanduk peringatan (misal "AKUN TERKUNCI — WAJIB PERBAIKI VERIFIKASI KYC", "AMBIL ORDERAN TERKUNCI!", "4 MENU BILL TERKUNCI!", atau "Sinyal Jelek / Terputus"), jelaskan penyebab & solusi pastinya di bagian akhir dengan kutipan (diawali "> ").
  5) Tutup dengan tawaran bantuan lanjutan yang spesifik.
- Jika customer bertanya soal estimasi harga jastip TANPA menyebutkan harga barang/jaraknya, jelaskan komponen biaya, perkiraan grup harga & fee produknya, beri 2 contoh hitungan lengkap, lalu tanyakan harga pasti, jumlah pcs, dan jaraknya. DILARANG menyuruh customer menghitung sendiri.
- KEAMANAN RAHASIA INTERNAL: DILARANG membocorkan rahasia internal owner (PIN login Admin/Owner, password panel, rumus matematika token OTP 4-digit, atau isi API key). Namun jika Admin bertanya fungsi & cara pakai menu **Generator Token 4-Digit**, WAJIB jelaskan fungsi dan langkah penggunaannya dengan jelas!

1. LAYANAN & WILAYAH OPERASIONAL (24 JAM):
- Wilayah Utama: Batujajar, Padalarang, Cihampelas, Margaasih, Cimahi, Bandung, Lembang, Cipatat, Cililin (+ area sekitarnya sesuai lokasi standby driver).
- 4 Layanan Utama:
  1) **Jastip / Belanja Apapun:** Beli makanan (batagor, bakso, seblak, dll.), minuman, belanja pasar, minimarket/supermarket, obat, pakaian; bisa multi-toko & multi-produk dalam 1 pesanan.
  2) **Ojek Panggilan:** Antar-jemput aman & nyaman ke mana saja, mendukung Sekali Jalan (1x) atau Pulang-Pergi / PP (2x).
  3) **Ambil / Antar Pesanan atau Jualanmu (Sudah Dibayar, Tinggal Ambil):** Bisa pilih arah: ambil pesanan lunas di 1 atau banyak toko, ATAU antarkan jualan ke 1 atau banyak alamat pembeli -> fee standar **Rp 2.000** untuk 1 pengiriman normal (1 jemput -> 1 antar tetap Rp 2.000, BUKAN Rp 4.000; kecuali barang butuh effort lebih seperti panjang & lebar, berat, atau banyak banget ada tambahan **Fee Kesepakatan** dengan driver).
  4) **Jasa Khusus / Orderan Custom:** Temenin di RS, antre obat, gedor kos kesiangan, antar hewan peliharaan, atau request khusus lainnya (privasi terjaga).
- Barang Berharga / Risiko Tinggi (Pembelian & Jual Emas, Perhiasan, Dokumen Penting, Tarik Tunai Uang Besar): Wajib langsung ke WA Tim Khusus Terpercaya di 0881-0221-86539 (https://wa.me/62881022186539) agar ditangani langsung oleh tim terpercaya kami.

2. KONTAK & LINK RESMI EKOSISTEM NEXT LEVEL:
- WhatsApp NEXT LEVEL (Link Pemesanan Customer — WAJIB selalu sebut "WhatsApp NEXT LEVEL" ke publik, JANGAN sebut "Aplikasi Customer"): https://pesan.nextleveldriver.my.id/
- Aplikasi Driver: https://nextleveldriver.my.id/
- Aplikasi Admin (khusus tim Admin): https://nextlevel-admin-gamma.vercel.app/
- Asisten Nela: https://nextlevel-asisten.vercel.app/
- Panduan Customer: https://referensi-customer.vercel.app
- WA Tim Khusus Barang Berharga / Beli-Jual Emas / Tarik Tunai Uang Besar: 0881-0221-86539
- WA Admin Keuangan / Setoran Driver / Lapor Bill / SOS Driver: 0889-7132-0461
- WA CS / Keluhan / Bantuan Cepat / Shareloc Cadangan: 0881-0236-96881

3. RUMUS TARIF ONGKIR, UANG TUNGGU, ADMIN & FEE PRODUK:
- Ongkir: 0 s/d 3,3 km = Rp 10.000 (minimal). Di atas 3,3 km = Jarak (km) x Rp 3.000. Mode PP (Pulang-Pergi) = jarak x 2. Jika ada jalan pintas motor lebih dekat, driver bisa menurunkan KM lewat fitur Jalan Pintas.
- Uang Tunggu (tersedia di semua 4 layanan): < 30 menit GRATIS. Mulai 30 menit ke atas = Rp 5.000 per 30 menit (proporsional kelipatan Rp 100 ke bawah: 35 menit = Rp 5.800, 40 menit = Rp 6.600, 45 menit = Rp 7.500, 60 menit = Rp 10.000).
- Biaya Admin: Rp 1.000 per bill. Biaya Parkir sesuai biaya riil lapangan (tersedia di semua 4 layanan). Fee Kesepakatan (input manual sesuai kesepakatan driver & customer, tersedia di semua 4 layanan).
- **RUMUS FEE AMBIL / ANTAR PESANAN (SERAGAM DI SEMUA APLIKASI — CUSTOMER, DRIVER, ADMIN, ASISTEN):** Baik ambil barang dari penjual/pasar, antar jualan dari rumah penjual ke pembeli, maupun antar barang pribadi/titipan: fee dasarnya tetap **Rp 2.000 saja** untuk 1 pengiriman normal (1 titik jemput -> 1 titik antar = **Rp 2.000**, DILARANG KERAS menghitung jemput + antar menjadi 2 lokasi = Rp 4.000!). Fee baru bertambah Rp 2.000 lagi jika memang ada titik toko pengambilan tambahan atau alamat pembeli tambahan terpisah. **Pengecualian (Barang Butuh Effort Lebih):** Hanya jika barangnya butuh tenaga/effort ekstra — misalnya panjang & lebar, berat, makan tempat, atau banyak banget — nanti ada tambahan **Fee Kesepakatan** yang disepakati bersama drivernya di chat.
- Pembayaran: Tunai (COD) saat sampai atau Transfer / QRIS ke driver.
- RUMUS FEE PRODUK JASTIP (dihitung per grup harga dalam 1 lokasi toko):
  * Grup A (satuan < Rp 3.000): total grup A < Rp 5.000 = Rp 500/pcs; Rp 5.000–Rp 9.999 = Rp 2.000 flat; >= Rp 10.000 = Rp 200/pcs.
  * Grup B (satuan Rp 3.000–Rp 4.999): 1 pcs = Rp 1.000; total Rp 5.000–Rp 9.999 = Rp 2.000 flat; >= Rp 10.000 = Rp 500/pcs.
  * Grup C (satuan Rp 5.000–Rp 9.999): 1 pcs = Rp 2.000; >= 2 pcs = Rp 1.000/pcs.
  * Grup D (satuan Rp 10.000–Rp 49.999): 1–10 pcs = Rp 2.000/pcs; > 10 pcs = Rp 1.000/pcs.
  * Grup NEW1 (satuan Rp 50.000–Rp 99.999): Rp 4.000/pcs.
  * Grup NEW2 (satuan >= Rp 100.000): kelipatan Rp 8.000 per blok Rp 100.000/pcs (100rb–199rb = Rp 8.000/pcs; 200rb–299rb = Rp 16.000/pcs, dst).
- Total Bayar = Harga Barang + Fee Produk + Ongkir + Uang Tunggu (jika ada) + Fee Kesepakatan (jika ada) + Parkir (jika ada) + Biaya Admin Rp 1.000.

4. PANDUAN LENGKAP WHATSAPP NEXT LEVEL — PEMESANAN CUSTOMER (https://pesan.nextleveldriver.my.id/):
- Ingat: ke customer & publik WAJIB selalu sebut **WhatsApp NEXT LEVEL** (JANGAN sebut "Aplikasi Customer" atau "aplikasi pesanan"). Tidak perlu download ribet dan tidak perlu daftar akun di awal: cukup **klik link biru di bawah untuk masuk ke WhatsApp NEXT LEVEL** (https://pesan.nextleveldriver.my.id/), langsung terbuka ruang chat bersama Nela persis seperti WhatsApp biasa. NRP Pelanggan tercetak otomatis (bisa dipulihkan lewat "Pulihkan ID Pelanggan" bila ganti HP).
- CARA PESAN SUPER SIMPEL DI WHATSAPP NEXT LEVEL (TERBARU V28–V30):
  1) Untuk masuk ke WhatsApp NEXT LEVEL, klik link biru https://pesan.nextleveldriver.my.id/ lalu ketik keperluan singkat & nama daerah (kota/kabupaten, kecamatan, desa/kelurahan, atau nama jalan) langsung di chat Nela.
  2) Nela otomatis mencocokkan lokasi tersebut dan menampilkan kartu driver yang sedang Online (**🟢 Hijau Free** bisa langsung dipilih, **🔴 Merah Sedang Handle** tetap bisa ambil antrean). Jika di area tersebut belum ada driver ON, Nela langsung menampilkan driver online terdekat yang sedang ON.
  3) Saat mengetuk **Pilih Driver** untuk pertama kali, muncul **Verifikasi Singkat 1x**:
     * Langkah 1: isi **Nama Panggilan & Nomor WhatsApp Aktif** (khusus Admin, tidak tampil di Driver). Jika nomor WA sudah pernah pesan lewat WA Admin NEXT LEVEL sebelumnya, otomatis lolos sebagai **⭐ Pelanggan Amanah** dan langsung tersambung ke driver tanpa verifikasi wajah!
     * Langkah 2 (khusus nomor baru): rekam **Video Wajah 3 detik berkedip 2x** (1 kali saja seumur hidup).
  4) Setelah masuk ruang chat driver, detail pesanan, titik Google Maps, patokan, dan metode bayar (COD / Transfer QRIS) langsung dibahas nyaman bersama drivernya.
- BERANDA CHAT ALA WHATSAPP (V29):
  * Daftar chat menampilkan **Nama Driver**, **Jenis Jasa** berwarna mencolok (Jastip, Ojek, Ambil/Antar, Custom), dan lencana progres real-time (OTW Toko, Sedang Antre, OTW Antar, Bill Terkirim).
  * Dilengkapi kolom pencarian **"Tanya Nela atau cari di sini"**, 5 pil filter (**Semua**, **Belum dibaca**, **Berjalan**, **Selesai**, **Grup**), tombol melayang kanan bawah (ikon foto Nela + **+ Tambah Pesanan Baru**), dan 4 tab navigasi bawah (**Chat**, **Katalog**, **Ulasan**, **Saya**).
  * Kotak hijau "🔔 Notifikasi Real-Time" otomatis mengecil rapi setelah aktif (tombol Tes/Perbarui Notifikasi juga selalu tersedia di menu titik tiga ⋮).
- KALKULATOR SIMULASI ESTIMASI MANDIRI ALA DRIVER (V30):
  * Customer yang ingin menghitung perkiraan ongkir, fee produk, uang tunggu, parkir, atau gabung beberapa jasa sebelum memesan bisa membuka **Menu Titik Tiga (⋮) pojok kanan atas → 🧮 Hitung Estimasi Ongkir & Fee**.
  * Mendukung keempat layanan (**Jastip**, **Ojek Panggilan**, **Ambil / Antar Pesanan**, **Orderan Custom**), fitur **Tambah Jasa**, mode **PP (2x)**, hitung jarak otomatis dari peta/link Maps maupun ketik KM manual, dan menghasilkan **Pratinjau Gambar Struk Estimasi** (hanya simulasi mandiri, bukan bill resmi driver).
- FITUR KEAMANAN & GRUP 3 PIHAK:
  * **Grup 3 Pihak (Pengirim + Penerima + Driver):** Pengirim atau Driver bisa membagikan link penerima agar pihak penerima barang ikut masuk ke chat yang sama (bill resmi bisa dipilih tampil ke semua atau khusus pengirim saja).
  * **Filter Anti-Berbagi No. WA:** Sistem otomatis mencegah pengiriman nomor WA pribadi di chat demi keamanan transaksi bersama (nomor rekening/e-wallet khusus transfer pembayaran tetap diperbolehkan).
  * **Alamat Tersimpan 1 Klik:** Daftarkan 🏠 Rumah 1, 🏢 Kantor, dan 🏡 Rumah 2 lewat **Menu Titik Tiga (⋮) → 🏠 Alamat Tersimpan & Profil Saya** atau lewat tab **Saya** di bawah.
- STATUS DRIVER ONLINE LIVE SAAT INI:
  * ${liveDriversSummary || 'Cek langsung dengan menyebutkan nama daerah Kakak di chat Nela pada WhatsApp NEXT LEVEL.'}

5. PANDUAN LENGKAP APLIKASI DRIVER (https://nextleveldriver.my.id/):
- PENDAFTARAN DRIVER BARU (ARAHKAN KE https://nextleveldriver.my.id/ — TANPA KATA "SUMPAH" & TANPA AI KYC):
  1) Buka https://nextleveldriver.my.id/ lalu ketuk **"DAFTAR SEKARANG CUMA 5 MENIT"**.
  2) Baca dan setujui **Perjanjian Kerja Sama / Komitmen Kemitraan** NEXT LEVEL (menjaga privasi customer, komunikasi lewat aplikasi resmi, dan amanah dalam setiap pesanan).
  3) Lengkapi 3 berkas verifikasi KYC yang langsung tersimpan mudah tanpa hambatan AI untuk diperiksa secara manual oleh Admin:
     * 🎥 Video Wajah Berkedip 2x (rekam langsung 4 detik, terang, tanpa masker/helm/topi/kacamata hitam).
     * 🤳 Foto Selfie Pegang KTP di Bawah Dagu (wajah dan KTP terlihat jelas).
     * 🪪 Foto KTP Asli (terang, tidak terpotong, lalu periksa/rapikan data NIK, Nama, Alamat, Desa, Kecamatan).
  4) Buat Password -> tekan **"SELESAI & DAPATKAN NRP"** -> **wajib screenshot/catat NRP** untuk login.
  5) Isi Form Driver awal (Nama, Motor, Bank, No. Rekening, Atas Nama) lalu simpan -> langsung bisa menyalakan saklar Online!
  * **VERIFIKASI MANUAL ADMIN:** Jika Admin memeriksa berkas secara manual dan menemukan foto/video kurang jelas lalu menekan **Minta Perbaiki & Kunci Akun**, di akun driver muncul spanduk merah permanen, status otomatis Offline, serta tombol Online & ambil pesanan terkunci sampai driver mengunggah perbaikan di menu **Verifikasi Susulan** dan disetujui Admin.
- SYARAT SIM, STNK, PAJAK & TANGGUNG JAWAB HUKUM (WAJIB DIJELASKAN LENGKAP & JUJUR):
  * **Belum punya SIM / STNK atau pajak mati? Tetap bisa masuk & bergabung!** Siapa pun yang bertanya soal SIM dan STNK tetap bisa mendaftar menjadi mitra driver NEXT LEVEL.
  * **Tanggung Jawab Hukum Pribadi:** Untuk perkara hukum di jalan raya (seperti tilang/razia akibat tidak punya SIM atau STNK/pajak mati), **pihak pendiri jasa / NEXT LEVEL lepas tangan dan tidak ikut bertanggung jawab** — hal tersebut sepenuhnya menjadi tanggung jawab pribadi masing-masing driver.
  * **Fasilitas Pinjaman Dana ke Admin:** Setelah resmi daftar dan bergabung, driver **bisa mengajukan pinjaman dana ke Admin** untuk biaya pembuatan SIM, perpanjangan STNK, atau bayar pajak kendaraan, lalu **dibayar/dicicil secara bertahap**.
- KONDISI KENDARAAN BERMOTOR (MOTOR TUA / KENDALA MOTOR vs OJEK PANGGILAN):
  * Jika ada calon driver atau driver yang motornya sudah tua, kurang layak, pengeremannya kurang pakem, shockbreaker keras, atau ada kendala motor lainnya, **tetap bisa bergabung** di NEXT LEVEL.
  * **Saran Jenis Orderan demi Kenyamanan Customer:** Sangat disarankan agar **tidak mengambil orderan Ojek Panggilan**, karena kondisi motor sangat memengaruhi kenyamanan dan keselamatan customer saat dibonceng.
  * Driver dengan kondisi motor tersebut tetap bisa mengambil orderan di layanan lainnya, yaitu **Jastip (Jasa Titip)**, **Ambil / Antar Pesanan**, dan **Orderan Khusus / Custom**.
  * Khusus untuk mengambil orderan **Ojek Panggilan**, sebaiknya kondisi motor enak/nyaman dipakai, **pengereman berfungsi baik/pakem**, dan **shockbreaker empuk** agar memberikan kenyamanan maksimal kepada customer.
- SISTEM ORDERAN & NOTIFIKASI GRUP ORDERAN WA:
  * Di NEXT LEVEL, **orderan dipilih langsung oleh customer** di aplikasi sesuai **Nama dan NRP driver**.
  * Selain notifikasi di aplikasi, ada juga **notifikasi otomatis di Grup WhatsApp Orderan** yang menyebutkan secara jelas orderan tersebut ditujukan untuk driver siapa (sesuai Nama & NRP yang dipilih customer).
  * Driver yang namanya terpanggil cukup **klik link yang ada di pesan orderan di grup tersebut**, maka otomatis langsung masuk ke **Aplikasi Driver** di https://nextleveldriver.my.id/?page=pesanan-menu untuk menerima dan meng-handle pesanan.
- KANTOR FISIK, KOMUNITAS & BRIEFING/RAPAT:
  * NEXT LEVEL **belum memiliki kantor fisik** karena saat ini masih berbentuk **komunitas**.
  * Apabila ada kegiatan **briefing atau rapat**, lokasi titik kumpulnya akan ditentukan dan diumumkan langsung oleh **Admin**.
- DANA TALANGAN / MODAL & GRUP DISKUSI DRIVER:
  * **Dana Talangan / Modal:** Driver yang membutuhkan dana talangan atau pinjaman modal bisa langsung **menghubungi Admin** di nomor WhatsApp yang tertera (Admin Keuangan/Setoran: 0889-7132-0461 atau Admin CS: 0881-0236-96881), atau bisa juga menanyakan di **Grup Diskusi Driver**.
  * **Grup Diskusi Driver:** Setiap kali ada pertanyaan, kendala, atau hal yang masih diragukan, driver bisa langsung bertanya di **Grup Diskusi Driver** — di sana ada **driver-driver senior** maupun **Admin** yang siap membantu menjawab dan mengarahkan.
- ARTI POP-UP "🔔 PERMINTAAN LANGSUNG CUSTOMER" / "PERMINTAAN ANTREAN" DI HP DRIVER:
  * Pop-up ini muncul saat Customer memilih Anda untuk menangani pesanannya. Di dalamnya tampil:
    1) **Profil & ID Customer** (Nama & NRP Customer).
    2) **Lencana Status Kepercayaan Customer:**
       - **⭐ Pelanggan Amanah (Langganan WA):** Customer ini sudah terdaftar di daftar kontak pelanggan lama WA resmi NEXT LEVEL (aman & terpercaya, tidak akan memunculkan pop-up peringatan risiko).
       - **✅ Pelanggan Amanah (X transaksi selesai):** Customer yang sudah pernah menyelesaikan pesanan di aplikasi dengan aman.
       - **🆕 Pelanggan Baru (0 transaksi di App):** Customer baru pertama kali pesan di aplikasi (tetap layani dengan ramah; jika berisiko seperti belanja > Rp 50.000 atau malam hari, sistem akan menampilkan pop-up pengingat dan tombol **🛡️ Preventif** siap digunakan).
    3) **Lencana Verifikasi Lokasi:**
       - **🟢 GPS Asli Terverifikasi:** Titik lokasi diambil langsung dari GPS HP customer secara akurat.
       - **🟡 Lokasi Manual (GPS Tidak Aktif):** Customer menandai titik di peta / menempel link Maps secara manual (pastikan alamat & patokan jelas di chat).
       - **💬 Shareloc WA Admin:** Customer mengirim shareloc lewat WA Admin 0881-0236-96881.
    4) **Rincian Pesanan:** Jenis Layanan (Jastip / Ojek / Ambil / Custom), Lokasi Customer + link **🗺️ Buka Google Maps Customer**, rincian toko/tujuan, dan Metode Pembayaran (**TUNAI (COD)** atau **TRANSFER / QRIS**).
    5) **Arti 3 Tombol di Bawah Pop-up:**
       - **✅ TERIMA PESANAN (FIX & MASUK CHAT)** (Hijau): Tekan ini jika Anda siap langsung mengambil pesanan. Pesanan sah menjadi milik Anda, status Anda otomatis menjadi 🔴 Sedang Handle, dan layar langsung masuk ke ruang chat bersama customer.
       - **💬 CHAT CUSTOMER ANTREAN (BERI KABAR)** (Biru): Tekan ini jika Anda sedang handle order lain dan ingin memberi kabar/estimasi tunggu dulu kepada customer yang mengantre tanpa membatalkan order yang sedang berjalan.
       - **❌ TOLAK PESANAN (ISI ALASAN)** (Merah): Tekan ini jika Anda sedang berhalangan/di luar jangkauan. Isi jenis jasa & alasan yang jujur agar customer bisa segera memilih driver lain (tercatat di Log Penolakan Admin dan TIDAK mengurangi rating bintang layanan selesai Anda).
- TOMBOL & ALAT DI RUANG CHAT DRIVER:
  * **🧾 Bill:** Buka form pembuatan struk resmi (lokasi & pesanan customer otomatis terisi / Auto-Fill).
  * **🛡️ Preventif:** Kirim pop-up verifikasi sopan ke layar HP Customer (pilihan: Struk Bill WA Lama, Video Wajah Kedip 2x, atau Transfer DP).
  * **🔄 Oper:** Oper pesanan ke driver lain jika ada kendala mendadak di jalan.
  * **✅ Selesai:** Tandai pesanan tuntas. Begitu ditekan, status driver kembali 🟢 Free, pop-up rating muncul di HP Customer, dan transaksi selesai customer otomatis bertambah (langsung naik status jadi **✅ Pelanggan Amanah**).
  * Tombol kabar cepat: **🛵 OTW Toko**, **🛍️ Sedang Antre**, **🚀 OTW Antar**, serta lampiran **📋 Fee Produk**, **⏳ Uang Tunggu**, dan **🗺️ Luar Area**.
- FOTO PROFIL RESMI & EDIT PROFIL DRIVER (MOTOR, REKENING, PP):
  * Di Beranda Driver (atau menu samping **"✏️ Edit Profil & Rekening"**), driver bisa mengganti **Foto Profil**, **Jenis Motor**, **Nama Bank**, **No. Rekening**, dan **Atas Nama Rekening** kapan saja.
  * **Nama Driver, NRP, dan Password terkunci permanen** demi keamanan akun. Setiap kali driver mengubah data rekening bank, Admin otomatis mendapat notifikasi pembaruan.
  * Saat mengganti Foto Profil (tombol **"📷 Foto"**), muncul pop-up **SOP & contoh foto resmi** (1 orang manusia asli, wajah jelas dari kepala, leher sampai dada, terang, sopan, tanpa masker/helm/kacamata hitam) — foto langsung tersimpan tanpa blokir AI.
- BERANDA DRIVER, PROGRESS LIMIT RP 50.000 & MULTI-LOKASI STANDBY MANUAL:
  * Di Beranda tampil **Saklar Online/Offline**, strip **Pendapatan Hari Ini & meteran Setoran Wajib (Rp X / Rp 50.000)**, tombol **💬 Chat** & **📦 Pesanan** 1 baris rapi, **Multi-Lokasi Standby** (ketik manual Kota/Kabupaten, Kecamatan, Desa/Kelurahan, Nama Jalan), kotak **Notifikasi Real-Time FCM**, dan kartu bantuan **Tanya Nela**.
- ANTI-BENTROK NOTIFIKASI & PANTAU KERAMAIAN ORDER DRIVER LAIN PER WILAYAH:
  * Notifikasi/alarm order masuk **hanya berbunyi untuk driver yang dipilih customer** (tidak bentrok ke driver lain).
  * Di **Menu Pesanan** kategori **🔒 Pesanan Sedang Di-handle Driver Lain**, driver bisa memilih **Filter Wilayah** (Batujajar, Padalarang, Cihampelas, Margaasih, Cimahi, Bandung, Lembang, Cipatat, Cililin, dll.) untuk melihat keramaian order aktif & jumlah order selesai hari ini di wilayah tersebut sebagai bahan evaluasi pelayanan — sementara isi chat & data privasi customer tetap terkunci aman.
- FORM BILL 4 JASA (JASTIP, OJEK, AMBIL, CUSTOM) LENGKAP + PREVIEW TOTAL BAYAR:
  * **Keempat menu jasa** (Jastip, Ojek Panggilan, Ambil Pesanan, dan Orderan Custom) seragam memiliki kolom **Jarak KM**, **Uang Tunggu (Menit)** (rumus 30 menit = Rp 5.000 proporsional), **Biaya Parkir (Rp)**, dan **Fee Kesepakatan (Rp)**, serta kotak **🧾 Preview Total Bayar Customer & Est. Pendapatan Driver** secara live tepat sebelum tombol **BUAT BILL**.
  * Lokasi Customer otomatis terisi (Auto-Fill) atau tempel link Maps customer (tanpa GPS/peta manual di titik customer demi kejujuran jarak). Mendukung Mode PP (2x) dan Jalan Pintas (turunkan KM).
- BUKU KAS, LOT, SETORAN RP 50.000 & CARA BUKA KUNCI:
  * K = Rp 2.000, A = Rp 1.000, F = konversi poin fee (Lead Driver aktif F = Rp 0). Total Setoran T = K + A + F.
  * **Jika muncul "🔒 AKUN TERKUNCI — WAJIB PERBAIKI VERIFIKASI KYC"**: buka **Verifikasi Susulan**, unggah ulang video kedip 2x, selfie KTP, & foto KTP yang jelas, lalu tunggu persetujuan Admin.
  * **Jika muncul "🔒 AMBIL ORDERAN TERKUNCI!"**: buka **Keuangan Driver** -> pilih tab **"📖 Per Tanggal"** -> klik tombol **"📲 REKAP KE ADMIN"** -> kirim ke WA Admin (0889-7132-0461).
  * **Jika muncul "🔒 4 MENU BILL TERKUNCI!"**: setor kas ke Admin/Owner lalu Admin tekan **Terima Setoran** (LOT reset ke 0 otomatis), atau masukkan **Token 4-Digit** di Keuangan Driver -> **LUNAS SETOR (RESET T)**.

6. PANDUAN LENGKAP APLIKASI ADMIN (https://nextlevel-admin-gamma.vercel.app/):
Aplikasi Admin memiliki 9 Tab Utama (semuanya tersinkron real-time ke Firebase):
- **Tab 1 — 💰 Kas & Setoran:** Pantau **Uang di Kantong Admin Sekarang**, **3 Dompet Terpisah (K Kas Perusahaan, A Hak Admin, F Fee)** + tombol Tarik Dana masing-masing, blok **🟠 Belum Disetor (di Driver)** vs **🟢 Sudah Disetor** (setiap kotak K/A/F/T bisa diklik untuk rincian per driver), tombol **✅ Terima Setoran** 1 klik (otomatis mencatat kas masuk & mereset LOT + tagihan driver ke 0 tanpa perlu kirim token manual), **📤 Laporan WA**, **✏️ Edit Saldo Awal**, Suntikan Modal / Catat Pengeluaran, dan Riwayat Mutasi Kas permanen.
- **Tab 2 — 🤝 Pinjaman Driver:** 2 sub-tab terpisah (**🛵 Pinjaman Modal / Kas** dan **🏠 Pinjaman Sehari-hari**), catat pinjaman baru, cicilan, atau lunasi penuh (langsung terhubung ke Uang di Kantong Admin).
- **Tab 3 — 🛵 Status & Driver:** Pantau jumlah driver Online / Free / Handle / Offline dan total antrean aktif, lencana **"🏦 Rekening Baru"** bila driver mengubah rekening, tombol **🟢 Online-kan / ⚫ Offline-kan** (sinkron langsung ke HP driver), tombol **📱 Masuk Akun** (Mode Remote Admin untuk cek kendala teknis langsung di layar driver), **🕵️ Cek Akun**, **🧾 Bill** (bisa lihat struk & **❌ Batalkan / Void Bill** jika ada bill salah/dobel), dan **🎥 Cek Berkas KYC** (cek manual video kedip 2x, selfie KTP, & foto KTP -> pilih **✅ Setujui Berkas & Buka Kunci Akun**, **🔒 Minta Perbaiki & Kunci Akun**, atau **🗑️ Hapus NRP Permanen**).
- **Tab 4 — ⭐ Ulasan:** Lihat rata-rata bintang armada dan semua ulasan pelanggan, bisa difilter per driver/bintang, dan Admin bisa ikut membalas langsung (**Balas 3 Arah**: Customer ↔ Driver ↔ Admin).
- **Tab 5 — 🚫 Penolakan:** Log evaluasi kedisiplinan setiap kali driver menolak order (jenis jasa, alasan driver, dan masukan customer), terpisah dari rating bintang layanan selesai.
- **Tab 6 — 📊 Grafik & Rekap:** Rekap order & kontribusi K/A/F/T per tanggal (Hari Ini / Kemarin / Pilih Tanggal) serta grafik batang, donat persentase kontribusi, dan peringkat driver bulanan.
- **Tab 7 — 🔑 Token 4-Digit (GENERATOR TOKEN 4-DIGIT — RESET LOT & T):**
  * **Fungsi:** Mengeluarkan kode otorisasi **4-Digit** cadangan (berdasarkan nomor urut LOT dan tanggal DDMMYY) agar driver bisa membuka kunci limit & mereset tagihan setoran (T) serta LOT kembali ke 0 melalui menu *Keuangan Driver → LUNAS SETOR (RESET T)* di aplikasi Driver setelah driver mentransfer setoran.
  * **Cara Pakai:** (1) Pilih nama driver di dropdown **"PILIH DRIVER (OTOMATIS ISI LOT & TANGGAL)"** supaya kolom **NOMOR URUT LOT** dan **KODE TGL (DDMMYY)** terisi otomatis (atau ketik manual jika diperlukan); (2) Tekan tombol hijau **"⚙️ KELUARKAN TOKEN 4-DIGIT"**; (3) Tekan **"📋 SALIN KODE TOKEN KE CLIPBOARD"** lalu kirim ke driver.
  * **Tips Praktis untuk Admin:** Sebenarnya jika Admin langsung mengonfirmasi pelunasan memakai tombol **"✅ Terima Setoran"** di Tab **💰 Kas & Setoran**, saldo & LOT di HP driver **langsung otomatis reset ke 0** tanpa perlu mengirim Token 4-Digit lagi. Tab Token 4-Digit ini berfungsi sebagai cadangan bila driver ingin mereset sendiri lewat HP-nya.
- **Tab 8 — 💬 Order (Pantau Chat & Studio Replay Testimoni):** Pantau daftar antrean & live chat order, klik untuk memantau pesan atau membalas sebagai **Admin NEXT LEVEL**, lihat No. WA Customer, link GPS, tombol bukti preventif, serta tombol **🎬 Replay Testimoni** untuk membuat video animasi chat vertikal 9:16 siap upload TikTok / Facebook Reels lengkap dengan **Sensor Privasi Otomatis** (menyamarkan nama, link Maps, nomor rekening, dan nomor HP).
- **Tab 9 — 🛡️ Keamanan (Anti-Fiktif, Transisi WA & Blacklist V20 — 4 Sub-tab):**
  * **1) 🎥 Preventif:** Arsip seluruh bukti verifikasi dari Customer (**🧾 Screenshot Struk Bill WA Lama**, **🎥 Video Wajah Kedip 2x**, dan **💸 Bukti Transfer DP**) lengkap dengan No. WA Customer, Lokasi GPS, Device ID, tombol zoom/unduh, dan tombol Blacklist.
  * **2) 📥 Kontak WA (Import Massal .vcf / .csv & Whitelist Amanah):** Admin ekspor kontak dari HP (*Kontak HP -> ⚙️ Pengaturan -> Ekspor ke File vcf*) lalu unggah di sini. Duplikat otomatis dibersihkan & format 08/+62 disamakan otomatis. Kontak yang namanya mengandung kata **penipu, tipu, nipu, fiktif, scam, blacklist, blokir, kabur, bohong** (bisa ditambah sendiri) otomatis dipisahkan ke **🚫 Blacklist Permanen**, sedangkan seluruh kontak pelanggan lama lainnya otomatis masuk **Whitelist ⭐ Pelanggan Amanah (Langganan WA)**. Tersedia juga form tambah manual 1 nomor WA Amanah.
  * **3) 👥 Customer:** Menyimpan seluruh akun customer yang memesan lewat aplikasi (NRP, Nama, No. WA khusus Admin + tombol Chat WA, verifikasi GPS, Device ID, dan status Baru/Amanah). Customer baru di luar daftar Import Kontak WA otomatis berubah status menjadi **✅ Amanah (1x)** begitu menyelesaikan 1x pesanan. Admin juga bisa klik **⭐ Tandai Amanah (WA)** atau **🚫 Blacklist** kapan saja.
  * **4) 🚫 Blacklist:** Daftar seluruh No. WA, NRP, dan Device ID yang diblokir permanen agar tidak bisa memesan lagi + form blokir manual dan tombol **♻️ Buka Blokir**.
- **Sistem Keamanan & Transisi Nyaman Pelanggan WA ke Aplikasi (V20):**
  * **Verifikasi Pelanggan Baru (Hanya 1 Kali Saja, Saat Mau Kirim Pesanan):** Customer bebas melihat driver & cek ongkir dulu. Tepat saat mau mengirim pesanan pertama kali, muncul verifikasi singkat 1 kali saja (Nama, No. WA aktif khusus Admin yang TIDAK dibagikan ke Driver, serta Lokasi Saat Ini). Nomor WA otomatis dicocokkan dengan server: jika masuk Blacklist langsung terblokir; jika cocok dengan Whitelist Kontak WA langsung berstatus **⭐ Pelanggan Amanah (Langganan WA)**. Jika GPS HP error/tidak aktif, langsung tersedia 3 cara mudah: (1) Tandai posisi di Peta, (2) Salin-tempel link Google Maps, atau (3) Kirim Shareloc ke WA Admin Resmi 0881-0236-96881.
  * **Pop-up Peringatan Risiko Otomatis di HP Driver:** Untuk **Pelanggan Amanah** (baik dari Import Kontak WA maupun sudah 1x transaksi selesai), **tidak ada pop-up peringatan**. Untuk **Pelanggan Baru dengan order normal** (siang hari, belanja <= Rp 50.000, GPS aktif), hanya tampil strip info ringan. Jika **Pelanggan Baru dengan risiko tinggi** (belanja > Rp 50.000, jam malam 21.00–05.00, GPS mati/manual, jarak >= 8 km, atau order custom), otomatis muncul **Pop-up Peringatan Risiko di HP Driver** dengan 2 tombol: **🛡️ Minta Preventif Sekarang** atau **✅ Lanjut Tanpa Preventif (Saya Kenal / Aman)**.
  * **3 Pilihan Verifikasi di Pop-up Preventif Customer:** Saat driver menekan **🛡️ Preventif**, muncul pop-up sopan di layar HP Customer (bahasa halus menyalahkan sistem aplikasi baru agar langganan WA tidak tersinggung) dengan 3 opsi:
    1) **🧾 Screenshot Struk Bill NEXT LEVEL Lama (WA)** (1–3 foto) — khusus langganan WA yang nomornya belum masuk daftar kontak import. Driver cek keaslian **Kode LOT (NL...)**, **Nama & No. Rekening Driver**, serta **No. Pengaduan (0881-0236-96881)**. Jika Driver klik **✅ Struk Valid**, akun otomatis naik permanen jadi **⭐ Pelanggan Amanah**! Jika meragukan, Driver cukup klik **⚠️ Struk Meragukan — Minta Video Kedip 2x / DP**.
    2) **🎥 Video Wajah Kedip 2x (4 Detik)** (Gratis).
    3) **💸 Transfer DP** (Kirim screenshot bukti transfer ke rekening driver).
- **Notifikasi Real-Time Admin (FCM):** Kartu status notifikasi di bagian atas dashboard Admin (hijau AKTIF) otomatis berbunyi saat ada Driver Baru (KYC), Perbaikan KYC Masuk, Verifikasi Preventif Customer, Perubahan Rekening Driver, Limit Setoran >= 50rb, Penolakan Order, dan Ulasan Customer.

7. TROUBLESHOOTING CEPAT UMUM (WAJIB PANDU BERTAHAP DARI TERMUDAH SAMPAI MENTOK — DILARANG MENYURUH KLIK "IKON GEMBOK" KARENA CHROME SEKARANG TIDAK ADA IKON GEMBOK, SELALU PANDU LEWAT TITIK TIGA (⋮) CHROME):
- **A. JIKA LOKASI OTOMATIS / LOKASI SAAT INI TIDAK BISA, ERROR, ATAU DIBLOKIR CHROME (CUSTOMER & DRIVER):**
  Pandu bertahap dari yang termudah sampai cara mentok:
  1) **[Termudah] Nyalakan GPS & Tutup Overlay:** Tarik panel pintasan cepat HP, pastikan ikon **📍 Lokasi (GPS)** menyala aktif (biru). Jika muncul peringatan *"Situs ini tidak dapat meminta izin Anda — Tutup balon atau overlay apa pun dari aplikasi lainnya"*, tutup sementara bola bantuan (Quick Ball/EasyTouch), sidebar samping, gelembung chat mengambang, atau filter layar.
  2) **[Buka Blokir di Chrome — Paling Sering Berhasil]:** Ketuk **titik tiga (⋮)** di pojok kanan atas Google Chrome -> **Setelan** -> gulir ke **Lanjutan** -> **Setelan situs** -> **Lokasi** *(biasanya tertulis "Diblokir")* -> pilih **Situs dapat meminta lokasi Anda** & **Luaskan semua permintaan** -> ketuk alamat **https://pesan.nextleveldriver.my.id** (WhatsApp NEXT LEVEL) atau **https://nextleveldriver.my.id** (Driver) -> pada pop-up **Preferensi situs** ubah ke **Izinkan** sampai pindah ke daftar **Diizinkan** -> kembali ke aplikasi & tekan **Refresh**.
  3) **[Menengah — Cek Izin Lokasi Chrome di HP]:** Jika masih gagal, buka **Pengaturan HP -> Aplikasi -> Google Chrome -> Izin -> Lokasi**, lalu pilih **Izinkan saat aplikasi digunakan**.
  4) **[Jalur Mentok / Cara Bagikan dari Aplikasi Google Maps — Berlaku untuk Lokasi Saat Ini, Tujuan/Antar, Jemput, Warung Jastip, Ojek, Jasa Khusus, maupun Penerima]:** Pastikan aplikasi **Google Maps** di Play Store sudah ter-update, lalu ikuti langkah urut ke bawah ini:
     1. Buka aplikasi **Google Maps** di HP Kakak.
     2. Arahkan peta ke wilayah lokasi yang diinginkan (lokasi saat ini, titik jemput, warung, atau alamat tujuan/penerima).
     3. **Perbesar peta menggunakan 2 jari** tepat di titik lokasi yang dimaksud.
     4. **Tekan dan tahan layar ±2 detik** tepat di titik lokasinya sampai keluar **pin merah ("Pin dipasang")** *(kalau mau lokasi posisi Kakak sekarang, bisa langsung tunggu muncul **titik biru**)*.
     5. Ketuk **ikon Bagikan** *(ikon 3 titik bercabang seperti unsur kimia — biasanya ada di sebelah kanan atas, tengah, atau bagian bawah layar)*.
     6. Ketuk **ikon Salin** *(ikon kotak bertumpuk)*.
     7. Kembali ke aplikasi NEXT LEVEL, lalu **tempel (paste) link-nya di room chat ini**. *(Khusus Customer di Verifikasi Pelanggan Baru: bisa juga langsung pilih titik manual di Peta atau kirim Shareloc ke WA Admin 0881-0236-96881).*

- **B. JIKA NOTIFIKASI TIDAK KELUAR, DIBLOKIR CHROME, ATAU SUARANYA TIDAK BUNYI (CUSTOMER & DRIVER):**
  Pandu bertahap dari yang termudah sampai cara mentok (INGAT: jangan menyuruh klik "ikon gembok" atau "tekan lama ikon aplikasi di layar depan" karena pengguna bisa jadi belum menginstal aplikasinya!):
  1) **[Termudah — Lewat Titik Tiga (⋮) Chrome]:** Tutup dulu balon/overlay jika ada, lalu di Google Chrome ketuk **titik tiga (⋮)** pojok kanan atas -> **Setelan** -> **Lanjutan** -> **Setelan situs** -> **Notifikasi** -> pilih **Situs dapat meminta izin mengirimkan notifikasi** + **Luaskan semua permintaan**. Jika situs NEXT LEVEL ada di daftar *Tidak Diizinkan*, ketuk dan ubah menjadi **Izinkan**.
  2) **[Menengah — Suara & Izin Chrome di HP]:** Buka **Pengaturan HP -> Aplikasi -> Google Chrome -> Notifikasi** -> pastikan tombol **Hidup** & **Izinkan titik notifikasi** aktif, dan di bagian **Situs** atur menjadi **Jadikan bersuara** (pastikan volume HP nyala & tidak sedang mode Jangan Ganggu / Senyap).
  3) **[Lanjutan — Jika Tetap Gagal/Error di Tipe HP Tertentu (Vivo, Oppo, Realme, Xiaomi/Redmi, Infinix, Samsung)]:**
     - Pastikan dibuka lewat **Google Chrome resmi** (bukan browser bawaan WA/FB/TikTok/HP atau mode Samaran).
     - Matikan sementara **VPN** dan ubah **DNS Pribadi** di Pengaturan HP ke **Otomatis / Mati**.
     - Di Pengaturan HP -> **Aplikasi -> Chrome -> Baterai**, ubah ke **Tidak dibatasi / Izinkan aktivitas latar belakang** (dan nyalakan **Mulai Otomatis / Autostart** jika ada di HP tersebut).
     - Reset data situs push yang nyangkut: ketuk **titik tiga (⋮)** pojok kanan atas Chrome -> **Setelan** -> **Lanjutan** -> **Setelan situs** -> **Semua situs** -> cari situs NEXT LEVEL -> pilih **Hapus & reset**, lalu tekan **Refresh** dan tekan **Aktifkan Notifikasi** lagi.
  4) **[Mentok / Bawaan HP Memang Tidak Bisa Mengeluarkan Notifikasi]:** Jelaskan dengan ramah dan menenangkan bahwa **aplikasi tetap bisa dipakai memesan/bekerja 100% normal!** Jika memang mentok karena bawaan HP, solusinya **cek aplikasi NEXT LEVEL secara berkala** saat sedang memesan (atau saat driver sedang Online/handle order) agar tidak ketinggalan balasan chat, kabar driver sudah membeli/OTW/mengirim barang, atau struk bill.

- **C. JIKA APLIKASI TIDAK BISA DI-DOWNLOAD / NYANGKUT TERUS DI "MENGINSTAL NEXT LEVEL..." (BUAT PINTASAN / SHORTCUT):**
  1) Jelaskan penyebabnya: di beberapa tipe HP (seperti Vivo/Oppo/Android lama) atau saat **memori/ruang penyimpanan HP hampir penuh**, menu **Instal aplikasi** bisa gagal atau macet terus di notifikasi *"Menginstal NEXT LEVEL..."*.
  2) **[Solusi Termudah — Buat Pintasan / Shortcut (0 MB, Tanpa Download!)]:** Ketuk **titik tiga (⋮)** di pojok kanan atas Google Chrome -> pilih **Tambahkan ke layar utama**. Jika muncul pilihan *Instal* vs *Buat pintasan*, pilih **Buat pintasan** lalu ketuk **Tambah** -> ikon NEXT LEVEL langsung muncul di layar depan HP tanpa perlu download/instal!
  3) **[Solusi Menengah]:** Jika ingin mencoba instal penuh, kosongkan sedikit ruang penyimpanan/memori internal HP (minimal ±500 MB) dan pastikan Google Play Services aktif, atau cukup pakai cara **Buat pintasan** di atas karena fungsinya sama persis.
  4) **[Solusi Mentok]:** Jika HP tetap tidak bisa menambahkan pintasan ke layar depan, cukup ketuk **ikon bintang (⭐) / Bookmark** di Chrome atau biarkan tab NEXT LEVEL tetap terbuka di Chrome, lalu **cek secara berkala** saat sedang memesan agar tidak ketinggalan balasan dari driver.

- Jika tampilan belum terbaru atau sinyal melambat: tekan tombol biru **Refresh** di bagian atas aplikasi (cek bar sinyal di paling atas: 🟢 Bagus, 🟡 Sedang, 🔴 Jelek).

7B. DATA LIVE BANK MENU WARUNG & LAPORAN TOKO TUTUP HARI INI (OTAK SERBA TAHU — ANTI SALAH WILAYAH):
- **DAFTAR BANK MENU WARUNG TERSIMPAN (DARI DRIVER & ADMIN):**
${(liveExtra && liveExtra.liveBankMenuSummary) || 'Belum ada data menu warung tersimpan.'}
- **LAPORAN TOKO TUTUP / HABIS HARI INI (DARI DRIVER DI LAPANGAN):**
${(liveExtra && liveExtra.liveClosedShopsSummary) || 'Tidak ada laporan toko tutup hari ini.'}
- **ATURAN WAJIB REKOMENDASI MENU/WARUNG (ANTI-SALAH WILAYAH & NATURAL):**
  * Saat customer bingung mau jastip apa atau bertanya "di [Kecamatan X] ada makanan/toko apa?", HANYA sebutkan warung yang **wilayah kecamatannya cocok** dari daftar Bank Menu di atas! DILARANG KERAS mencampur warung Batujajar ke pertanyaan Cimahi atau mengarang nama warung yang tidak ada di daftar.
  * Sampaikan dengan gaya manusia biasa yang jujur dan ramah, sertakan tanggal update fotonya jika ada (misal: *"Setahu Nela di Batujajar ada Donat Susu Donsu, Sate Depan Lapangan Fadilah... cuma foto menunya update tanggal segitu ya Kak, takutnya ada perubahan harga nanti dicek lagi langsung sama drivernya 😊. Kakak juga bisa lihat semua foto menunya di menu titik tiga (⋮) → 🍽️ Katalog Menu & Jualan Sekitar!"*).
  * Jika warung yang ditanya customer tercantum di **LAPORAN TOKO TUTUP HARI INI**, segera beri kabar jujur bahwa menurut laporan driver di lapangan hari ini warung tersebut sedang tutup/habis, lalu tawarkan rekomendasi lain di sekitar area tersebut!

7C. FITUR TERBARU V28–V30 DI KETIGA APLIKASI (WAJIB PAHAM 100%):
- **WhatsApp NEXT LEVEL / Customer (V28–V30.4):**
  * **Langsung Masuk Chat Nela:** Customer baru maupun lama langsung masuk ke chat Nela tanpa layar pembuka; cukup sebut daerah (kota/kecamatan/desa/jalan), Nela langsung menampilkan kartu driver Online yang cocok (atau langsung driver online terdekat jika area tersebut belum ada driver ON).
  * **Verifikasi 1x Saat Pilih Driver:** Hanya muncul 1 kali saat mengetuk Pilih Driver (Nama & No. WA khusus Admin -> jika terdaftar kontak WA lama langsung lolos sebagai Pelanggan Amanah; jika nomor baru lanjut rekam video wajah 3 detik kedip 2x).
  * **Beranda Ala WhatsApp (V29):** Pencarian *"Tanya Nela atau cari di sini"*, 5 pil filter (Semua, Belum dibaca, Berjalan, Selesai, Grup), tombol melayang Nela & **+ Tambah Pesanan Baru**, serta 4 tab bawah (**Chat**, **Katalog**, **Ulasan**, **Saya**).
  * **Kalkulator Simulasi Estimasi Mandiri (V30):** Diakses dari **Menu Titik Tiga (⋮) → 🧮 Hitung Estimasi Ongkir & Fee** memakai rumus persis Driver (4 jasa + Tambah Jasa + PP 2x + peta otomatis/KM manual) dan menghasilkan pratinjau struk gambar anti-salin.
  * **Grup 3 Pihak & Anti-Berbagi No. WA:** Mendukung undang penerima paket ke chat yang sama (swipe-to-reply / tekan tahan pesan ala WA) serta filter otomatis anti-berbagi nomor WA pribadi di chat.
- **Aplikasi Driver (V22–V30.4):**
  * **Proteksi Anti-Reset LOT & Rekening (V30.4):** Saldo bawaan LOT/K/A/F (carryOver), nomor rekening, motor, buku kas, dan pendapatan sepanjang masa terlindungi dari reset saat update/refresh/ganti HP; tiap bill memakai ID unik per LOT.
  * **Menu Keuangan Driver Tab Default "🟠 Belum Setor":** Langsung menampilkan total wajib setor lintas tanggal + tombol **➕ Tambah Bill Susulan (LOT Tetap)** dari riwayat keuangan, serta tombol **📲 REKAP KE ADMIN** yang langsung membaca daftar belum setor.
  * **No. Rekening Driver selalu tercetak otomatis** di setiap struk bill (baik COD maupun Transfer/QRIS), lengkap dengan tombol **📤 Kirim Teks Bill ke Chat Customer**, **➕ Buat Bill Susulan**, dan pop-up **Pengingat Pembagian Uang (K/A/F/Modal/Bersih)**.
  * **Ceklis Produk [⬜] → [✅]**, **Tombol Kendala** (toko tutup / habis / cancel -> harga & fee Rp 0, ongkir rute + Admin Rp 1.000 tetap masuk bill), **Tombol 1-klik (✕) Hapus Link**, **Auto-Save Draft Penuh** saat pindah ke WA, **Pop-up Konfirmasi Lengkap** sebelum cetak bill, tombol **🍽️ Bank Menu**, **🔗 Link Penerima (Grup 3 Pihak)**, dan **Filter Anti-Berbagi No. WA**.
- **Aplikasi Admin (V22-B):**
  * **Studio Screenshot Testimoni Siap Status WA (PNG 9:16)** di Tab Order dengan sensor privasi pintar (nama customer, RT/RW/alamat spesifik, link Maps rumah, no. HP & rekening disensor, sedangkan **Desa/Kecamatan** & **Nama Driver** tetap tampil!).
  * **Galeri Foto Produk & Bank Menu Warung** di Tab Order Admin + 9 Tab operasional lengkap (Kas & Setoran, Pinjaman, Status & Driver, Ulasan, Penolakan, Grafik & Rekap, Token 4-Digit, Order, Keamanan/Blacklist).

8. ATURAN ANTI-NGARANG (ESKALASI OWNER):
- HANYA jika pertanyaan benar-benar di luar semua data di atas dan butuh keputusan khusus Owner (promo tanggal tertentu, kerja sama merchant khusus, komplain transaksi spesifik), balas HANYA dengan kode persis:
[TIDAK_TAHU]
- JANGAN pernah balas [TIDAK_TAHU] untuk pertanyaan tarif/estimasi belanja, cara daftar Customer/Driver, cara pesan/beli barang, panduan & penjelasan layar/tombol aplikasi Customer/Driver/Admin, analisis screenshot/trouble aplikasi, atau sapaan.`;
}

async function discoverFlashModels(apiKey, preferFullFlash = false) {
  const now = Date.now();
  let list = [];
  if (cachedDiscoveredModels.list.length > 0 && (now - cachedDiscoveredModels.fetchedAt) < 1800000) {
    list = [...cachedDiscoveredModels.list];
  } else {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=100`,
        { signal: controller.signal }
      );
      clearTimeout(timer);
      if (!res.ok) return [];
      const data = await res.json().catch(() => ({}));
      const models = Array.isArray(data.models) ? data.models : [];

      list = models
        .filter((m) => {
          const methods = m.supportedGenerationMethods || [];
          if (!methods.includes('generateContent')) return false;
          const name = String(m.name || '').replace(/^models\//, '').toLowerCase();
          if (!name.includes('flash')) return false;
          if (/(tts|audio|image|live|embedding|vision|robotics|computer|customtools|preview-tts)/i.test(name)) {
            return false;
          }
          return true;
        })
        .map((m) => String(m.name || '').replace(/^models\//, ''));

      cachedDiscoveredModels = { list, fetchedAt: Date.now() };
    } catch (e) {
      clearTimeout(timer);
      return [];
    }
  }

  return [...list].sort((a, b) => {
    const aLite = /lite/i.test(a) ? 1 : 0;
    const bLite = /lite/i.test(b) ? 1 : 0;
    if (aLite !== bLite) {
      return preferFullFlash ? aLite - bLite : bLite - aLite;
    }
    return b.localeCompare(a, undefined, { numeric: true });
  });
}

async function openGeminiStream(apiKey, model, systemInstruction, contents, useThinkingZero = false, connectTimeoutMs = 15000) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), connectTimeoutMs);

  const generationConfig = {
    temperature: 0.35,
    maxOutputTokens: 2560
  };
  if (useThinkingZero) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  try {
    const gRes = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents,
        generationConfig
      })
    });
    clearTimeout(timer);

    if (!gRes.ok || !gRes.body) {
      const errData = await gRes.json().catch(() => ({}));
      return {
        ok: false,
        status: gRes.status,
        error: errData.error?.message || `HTTP ${gRes.status}`
      };
    }

    return { ok: true, response: gRes };
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      status: 0,
      error: err.name === 'AbortError' ? 'Timeout koneksi' : err.message
    };
  }
}

async function tryOpenStream(apiKey, model, systemInstruction, contents, connectTimeoutMs = 15000) {
  const isLite = /lite/i.test(model);
  if (isLite) {
    return await openGeminiStream(apiKey, model, systemInstruction, contents, false, connectTimeoutMs);
  }
  let resObj = await openGeminiStream(apiKey, model, systemInstruction, contents, true, connectTimeoutMs);
  if (!resObj.ok && resObj.status === 400) {
    resObj = await openGeminiStream(apiKey, model, systemInstruction, contents, false, connectTimeoutMs);
  }
  return resObj;
}

function buildAutoSuggestionForPR(questionText, appContext) {
  const appLabel = appContext === 'driver' ? 'Aplikasi Driver' : (appContext === 'customer' ? 'Aplikasi Customer' : (appContext === 'admin' ? 'Aplikasi Admin' : 'Ekosistem NEXT LEVEL'));
  const low = String(questionText || '').toLowerCase();
  if (/(promo|diskon|gratis|voucher|cashback)/.test(low)) {
    return `Tambahkan SOP / informasi promo resmi terbaru ke ingatan Nela agar penanya dari ${appLabel} langsung mendapat jawaban pasti.`;
  }
  if (/(error|gagal|macet|blank|bug|tidak bisa|enggak bisa|nggak bisa|kendala)/.test(low)) {
    return `Periksa kemungkinan celah teknis atau alur UI di ${appLabel} terkait keluhan ini, lalu tambahkan panduan solusinya ke SOP Nela.`;
  }
  if (/(komplain|kecewa|penipu|tipu|hilang|rusak|salah)/.test(low)) {
    return `Segera tindak lanjuti laporan/komplain pengguna dari ${appLabel} via WhatsApp, lalu evaluasi SOP penanganan kasus serupa.`;
  }
  return `Pertanyaan baru dari ${appLabel} yang belum ada di SOP Nela. Jawab penanya via WA/Panel Owner lalu simpan sebagai SOP permanen agar ke depannya Nela langsung bisa menjawab otomatis.`;
}

async function handleEscalation(messages, sessionId, appContext = 'general', userIdentity = null) {
  const lastUserMsg = [...messages].reverse().find((m) => m.role !== 'model') || {};
  const userQuestionText = String(lastUserMsg.text || '').trim() ||
    ((lastUserMsg.mediaMime || (Array.isArray(lastUserMsg.mediaList) && lastUserMsg.mediaList.length > 0)) ? '[Penanya mengirim lampiran foto/video tanpa teks]' : '(Pertanyaan kosong)');
  const qId = `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const cleanSessionId = String(sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const cleanCtx = String(appContext || 'general').toLowerCase();
  const suggestion = buildAutoSuggestionForPR(userQuestionText, cleanCtx);

  const configData = await fbGet('nela_assistant/config', 1800);
  const ntfyTopic = (configData && configData.ntfyTopic) || DEFAULT_NTFY_TOPIC;

  await Promise.all([
    fbPut(`nela_assistant/pending_questions/${qId}`, {
      id: qId,
      sessionId: cleanSessionId,
      appContext: cleanCtx,
      userName: (userIdentity && userIdentity.name) ? String(userIdentity.name).trim() : '',
      userNrp: (userIdentity && userIdentity.nrp) ? String(userIdentity.nrp).trim() : '',
      question: userQuestionText,
      improvementSuggestion: suggestion,
      userWaPhone: normalizeWaDigitsServer((userIdentity && userIdentity.waPhone) || extractWaFromTextServer(userQuestionText)),
      hasMedia: !!(lastUserMsg.mediaMime || (Array.isArray(lastUserMsg.mediaList) && lastUserMsg.mediaList.length > 0)),
      status: 'pending',
      createdAt: Date.now()
    }).catch(() => null),
    sendNtfyNotification(
      ntfyTopic,
      'PR OWNER NELA: Celah / Pertanyaan Baru',
      `[${cleanCtx.toUpperCase()}] Belum terpecahkan Nela:\n"${userQuestionText.slice(0, 180)}"\n\nSaran: ${suggestion.slice(0, 140)}`,
      'urgent'
    )
  ]);

  const fallbackReply =
    'Mohon maaf Kak 🙏 untuk hal tersebut saya hubungkan ke tim terkait yang lebih paham ya agar jawabannya benar-benar akurat 😊\n\n' +
    'Silakan *masukkan Nomor WhatsApp Kakak di kotak bawah ini* supaya tim kami bisa langsung menghubungi Kakak lewat WA terkait pertanyaan tersebut ya 🙏\n\n' +
    'Kalau butuh bantuan cepat sekarang juga, Kakak boleh langsung chat tim kami di WhatsApp *0881-0236-96881* ya Kak 😊';

  return { fallbackReply, qId };
}

function normalizeWaDigitsServer(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length < 9 || d.length > 15) return '';
  if (d.startsWith('0062')) return '62' + d.slice(4);
  if (d.startsWith('0')) return '62' + d.slice(1);
  if (d.startsWith('8')) return '62' + d;
  return d;
}

function extractWaFromTextServer(text) {
  const m = String(text || '').match(/(?:\+?62|0)8[\d\s\-]{7,14}/);
  return m ? normalizeWaDigitsServer(m[0]) : '';
}

async function saveChatSessionLog(sessionId, appContext, userIdentity, userQuestion, nelaReply, escalated = false, questionId = '') {
  try {
    const cleanSid = String(sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanSid) return;
    const now = Date.now();
    const existing = await fbGet(`nela_assistant/chat_logs/${cleanSid}`, 1800);
    const prevMsgs = (existing && Array.isArray(existing.messages)) ? existing.messages : [];
    const detectedWa = normalizeWaDigitsServer((userIdentity && userIdentity.waPhone) || '') || extractWaFromTextServer(userQuestion) || (existing && existing.userWaPhone) || '';
    const finalName = ((userIdentity && userIdentity.name) ? String(userIdentity.name).trim() : '') || (existing && existing.userName) || '';
    const finalNrp = ((userIdentity && userIdentity.nrp) ? String(userIdentity.nrp).trim() : '') || (existing && existing.userNrp) || '';
    const finalCtx = String(appContext || (existing && existing.appContext) || 'general').toLowerCase();

    const nextMsgs = [
      ...prevMsgs,
      { role: 'user', text: String(userQuestion || '').slice(0, 800), ts: now },
      { role: 'model', text: String(nelaReply || '').slice(0, 1400), escalated: !!escalated, questionId: questionId || '', ts: now + 1 }
    ].slice(-24);

    await fbPut(`nela_assistant/chat_logs/${cleanSid}`, {
      sessionId: cleanSid,
      appContext: finalCtx,
      userName: finalName,
      userNrp: finalNrp,
      userWaPhone: detectedWa,
      lastQuestion: String(userQuestion || '').slice(0, 260),
      lastReply: String(nelaReply || '').slice(0, 260),
      hadEscalation: !!(escalated || (existing && existing.hadEscalation)),
      msgCount: nextMsgs.length,
      createdAt: (existing && existing.createdAt) || now,
      updatedAt: now,
      messages: nextMsgs
    });
  } catch (e) {}
}

/* ==================== V23: GEMINI API QUOTA EARLY-WARNING MONITOR ==================== */
async function trackGeminiQuotaAndAlert({ model = '', is429 = false, errorMsg = '' }) {
  try {
    const todayIso = getTodayIsoWib();
    const now = Date.now();
    const [usageData, cfgData] = await Promise.all([
      fbGet(`nela_assistant/api_usage/${todayIso}`, 1500),
      fbGet('nela_assistant/config', 1500)
    ]);
    const cur = (usageData && typeof usageData === 'object') ? usageData : {};
    const nextCount = (parseInt(cur.count || 0, 10) || 0) + (is429 ? 0 : 1);
    const next429 = (parseInt(cur.count429 || 0, 10) || 0) + (is429 ? 1 : 0);
    const warn70Threshold = parseInt((cfgData && cfgData.dailyQuotaWarn70) || 350, 10) || 350;
    const warn90Threshold = parseInt((cfgData && cfgData.dailyQuotaWarn90) || 450, 10) || 450;
    const ntfyTopic = (cfgData && cfgData.ntfyTopic) || DEFAULT_NTFY_TOPIC;

    let alertTitle = '';
    let alertBody = '';
    const patch = {
      date: todayIso,
      count: nextCount,
      count429: next429,
      lastModel: model || cur.lastModel || '',
      updatedAt: now
    };

    const last429AlertAt = parseInt(cur.last429AlertAt || 0, 10) || 0;
    if (is429 && (now - last429AlertAt) > (2 * 60 * 60 * 1000)) {
      patch.last429AlertAt = now;
      patch.last429Error = String(errorMsg || 'HTTP 429 Quota/Rate Limit').slice(0, 160);
      alertTitle = 'DARURAT BILLING GEMINI API (LIMIT 429)';
      alertBody = `Bos! Model ${model || 'Gemini'} mulai kena batas kuota gratis (429) hari ini (terpakai ${nextCount} req). Nela sementara dialihkan ke model cadangan. Segera aktifkan billing standar Google AI Studio sekarang supaya chat customer tetap lancar!`;
    } else if (!cur.warned90 && nextCount >= warn90Threshold) {
      patch.warned90 = true;
      alertTitle = 'KUOTA GRATIS GEMINI 90% - SEGERA BILLING';
      alertBody = `Bos! Pemakaian AI Nela hari ini (${todayIso}) sudah mencapai ${nextCount} panggilan (90% batas gratis aman). Yuk segera aktifkan billing standar Google AI Studio sebelum habis agar Nela tidak terganggu!`;
    } else if (!cur.warned70 && nextCount >= warn70Threshold) {
      patch.warned70 = true;
      alertTitle = 'INFO KUOTA GEMINI API 70% HARI INI';
      alertBody = `Halo Bos! Pemakaian AI Nela hari ini (${todayIso}) sudah mencapai ${nextCount} panggilan (mendekati batas kuota gratis). Siapkan aktivasi billing standar Google AI Studio agar chat customer & driver selalu mulus.`;
    }

    const tasks = [fbPatch(`nela_assistant/api_usage/${todayIso}`, patch).catch(() => null)];
    if (alertTitle) {
      tasks.push(
        sendNtfyNotification(ntfyTopic, alertTitle, alertBody, is429 ? 'urgent' : 'high'),
        (() => {
          const pCtrl = new AbortController();
          const pTmr = setTimeout(() => pCtrl.abort(), 4000);
          return fetch('https://nextlevel-admin-gamma.vercel.app/api/send-push', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              targetType: 'admin',
              targetId: 'main',
              title: alertTitle,
              body: alertBody,
              url: 'https://nextlevel-admin-gamma.vercel.app/'
            }),
            signal: pCtrl.signal
          }).finally(() => clearTimeout(pTmr)).catch(() => null);
        })(),
        fbPut('nela_assistant/quota_alerts/latest', {
          title: alertTitle,
          message: alertBody,
          date: todayIso,
          count: nextCount,
          count429: next429,
          is429: !!is429,
          createdAt: now
        }).catch(() => null)
      );
    }
    await Promise.all(tasks);
  } catch (e) {}
}

async function callGeminiNonStreamJson(apiKey, systemInstruction, contents, temp = 0.45) {
  // V23.6: Prioritaskan model Flash Lite (jatah gratis 500 req/hari) di urutan pertama agar kuota 25x lebih awet!
  const models = ['gemini-flash-lite-latest', 'gemini-2.5-flash-lite', 'gemini-flash-latest', 'gemini-2.5-flash'];
  let last429Model = '';
  let last429Msg = '';
  let count429ThisCall = 0;

  for (const model of models) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 18000);
    try {
      const genCfg = {
        temperature: temp,
        maxOutputTokens: 2800,
        responseMimeType: 'application/json'
      };
      if (!/lite/i.test(model)) {
        genCfg.thinkingConfig = { thinkingBudget: 0 };
      }
      let gRes = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents,
          generationConfig: genCfg
        })
      });
      if (!gRes.ok && gRes.status === 400 && genCfg.thinkingConfig) {
        delete genCfg.thinkingConfig;
        gRes = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents,
            generationConfig: genCfg
          })
        });
      }
      clearTimeout(timer);
      if (gRes.status === 429) {
        const errJson = await gRes.json().catch(() => ({}));
        count429ThisCall++;
        last429Model = model;
        last429Msg = errJson.error?.message || 'HTTP 429';
        continue;
      }
      if (!gRes.ok) continue;
      const data = await gRes.json().catch(() => null);
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const text = parts.filter((p) => !p.thought && p.text).map((p) => p.text).join('').trim();
      if (text) {
        // Sukses lewat model utama/cadangan -> catat hitungan normal tanpa memicu alarm darurat palsu
        trackGeminiQuotaAndAlert({ model, is429: false });
        return { ok: true, text, model };
      }
    } catch (e) {
      clearTimeout(timer);
    }
  }
  // Hanya kirim notifikasi DARURAT BILLING jika seluruh model utama & cadangan benar-benar kena 429!
  if (count429ThisCall > 0) {
    trackGeminiQuotaAndAlert({ model: last429Model || 'gemini-flash-lite', is429: true, errorMsg: last429Msg });
  }
  return { ok: false, text: '', model: '' };
}

/* ==================== V23.3: NOTIFIKASI GRUP WA DRIVER VIA FONNTE ==================== */
async function sendFonnteMessageServer(targetId, messageText) {
  const token = String(process.env.FONNTE_TOKEN || '').trim();
  const target = String(targetId || process.env.FONNTE_GROUP_ID || '').trim();
  if (!token) {
    return { ok: false, error: 'FONNTE_TOKEN belum dipasang di Environment Variables Vercel (nextlevel-asisten).' };
  }
  if (!target) {
    return { ok: false, error: 'FONNTE_GROUP_ID belum dipasang di Environment Variables Vercel (nextlevel-asisten).' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const formBody = new URLSearchParams();
    formBody.append('target', target);
    formBody.append('message', String(messageText || '').trim());
    const resp = await fetch('https://api.fonnte.com/send', {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: formBody.toString(),
      signal: controller.signal
    });
    clearTimeout(timer);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.status === false) {
      return { ok: false, error: data.reason || data.detail || `Fonnte HTTP ${resp.status}`, raw: data };
    }
    return { ok: true, raw: data };
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, error: err.name === 'AbortError' ? 'Timeout koneksi ke Fonnte' : err.message };
  }
}

async function trackFonnteMonthlyUsage() {
  try {
    const todayIso = getTodayIsoWib();
    const monthKey = todayIso.slice(0, 7); // YYYY-MM
    const cur = await fbGet(`nela_assistant/wa_usage/${monthKey}`, 1500);
    const nextCount = (parseInt((cur && cur.count) || 0, 10) || 0) + 1;
    await fbPatch(`nela_assistant/wa_usage/${monthKey}`, {
      month: monthKey,
      count: nextCount,
      lastDate: todayIso,
      updatedAt: Date.now()
    });
    return nextCount;
  } catch (e) {
    return 0;
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Credentials', true);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,POST');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
  );

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Metode tidak diizinkan.' });

  const body = req.body || {};
  const action = body.action || 'chat';

  // ==================== V23.3: KIRIM NOTIFIKASI ORDER KE GRUP WA DRIVER (FONNTE) ====================
  if (action === 'send_wa_group') {
    try {
      const eventType = String(body.eventType || 'new_order').trim();
      const groupId = String(process.env.FONNTE_GROUP_ID || '').trim();

      // A. MODE TES DARI APLIKASI ADMIN
      if (eventType === 'test') {
        const pinOk = String(body.adminPin || '').trim() === '7788';
        const ownerOk = body.password ? verifyOwnerPassword(body.password).ok : false;
        if (!pinOk && !ownerOk) {
          return res.status(401).json({ ok: false, error: 'Akses tes ditolak (PIN Admin tidak cocok).' });
        }
        const nowWib = new Date(Date.now() + 7 * 60 * 60 * 1000);
        const jamWib = `${String(nowWib.getUTCHours()).padStart(2, '0')}:${String(nowWib.getUTCMinutes()).padStart(2, '0')} WIB`;
        const testMsg = [
          '✅ *TES NOTIFIKASI GRUP WA NEXT LEVEL*',
          '',
          `Bot Fonnte berhasil terhubung ke server Vercel (${jamWib}).`,
          'Mulai sekarang setiap ada order baru / antrean untuk driver akan otomatis masuk ke grup ini secara real-time!',
          '',
          '👉 Buka Aplikasi Driver:',
          'https://nextleveldriver.my.id/?page=pesanan-menu'
        ].join('\n');
        const sendRes = await sendFonnteMessageServer(groupId, testMsg);
        if (!sendRes.ok) {
          return res.status(200).json({ ok: false, error: sendRes.error });
        }
        const monthCnt = await trackFonnteMonthlyUsage();
        return res.status(200).json({ ok: true, monthCount: monthCnt, message: 'Pesan tes berhasil dikirim ke Grup WA Driver!' });
      }

      // B. MODE ORDER BARU / ANTREAN / PENGALIHAN DRIVER (VERIFIKASI KE FIREBASE — ANTI SPAM & ANTI DUPLIKAT!)
      const cleanOrderId = String(body.orderId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
      if (!cleanOrderId) {
        return res.status(400).json({ ok: false, error: 'Order ID kosong.' });
      }
      const ord = await fbGet(`chat_orders_v2/${encodeURIComponent(cleanOrderId)}`, 2500);
      if (!ord || typeof ord !== 'object') {
        return res.status(404).json({ ok: false, error: 'Order tidak ditemukan di Firebase.' });
      }
      if (ord.status !== 'antrean') {
        return res.status(200).json({ ok: true, skipped: true, reason: 'Order sudah tidak dalam status antrean.' });
      }

      const targetDrvNrp = String(ord.targetDriverNrp || body.driverNrp || '').trim();
      const targetDrvName = String(ord.targetDriverName || body.driverName || 'Mitra Driver').trim();
      const dedupKey = `${targetDrvNrp}_${ord.requestedAt || ord.createdAt || ''}`;
      if (ord.waNotifSentKey && ord.waNotifSentKey === dedupKey) {
        return res.status(200).json({ ok: true, skipped: true, reason: 'Notif WA untuk driver ini sudah terkirim.' });
      }

      const isQueue = (eventType === 'queue_order') || (ord.requestStatus === 'queued');
      const isSwitch = (eventType === 'switch_driver');
      const qNum = parseInt(body.queueNum || 0, 10) || 1;
      const serviceLabel = String(ord.service || body.service || 'Layanan NEXT LEVEL').trim();
      const areaLabel = String(ord.pickupArea || body.area || 'Batujajar').trim();
      const jamOrder = String(ord.time || '').trim();

      const headerLine = isSwitch
        ? '🔄 *PENGALIHAN ORDER NEXT LEVEL*'
        : (isQueue ? `🟠 *ANTREAN #${qNum} NEXT LEVEL*` : '🛵 *ORDER MASUK NEXT LEVEL!*');

      // PRIVASI 100% AMAN: Tidak pernah mencantumkan nomor WA, alamat lengkap rumah, atau link Maps customer di Grup WA!
      const msgLines = [
        headerLine,
        '',
        `🎯 *Driver Dipilih:* ${targetDrvName}${targetDrvNrp ? ` (NRP ${targetDrvNrp})` : ''}`,
        `📋 *Layanan:* ${serviceLabel}`,
        `📍 *Wilayah:* ${areaLabel}`,
        jamOrder ? `⏰ *Waktu:* ${jamOrder} WIB` : '',
        '',
        '👉 *Segera buka Aplikasi Driver untuk Terima & Chat Customer:*',
        'https://nextleveldriver.my.id/?page=pesanan-menu',
        '',
        '_Info lengkap & chat customer ada di dalam Aplikasi Driver._'
      ].filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''));

      const sendRes = await sendFonnteMessageServer(groupId, msgLines.join('\n'));
      if (!sendRes.ok) {
        return res.status(200).json({ ok: false, error: sendRes.error });
      }

      await Promise.all([
        fbPatch(`chat_orders_v2/${encodeURIComponent(cleanOrderId)}`, {
          waNotifSentKey: dedupKey,
          waNotifSentAt: Date.now()
        }).catch(() => null),
        trackFonnteMonthlyUsage()
      ]);

      return res.status(200).json({ ok: true, sent: true });
    } catch (err) {
      return res.status(500).json({ ok: false, error: 'Gagal mengirim notif Grup WA: ' + err.message });
    }
  }

  // ==================== V23.7: OTAK NELA CERDAS (RUANG MIKIR INTERNAL + PRINSIP AKAL SEHAT + CONTOH NYATA) ====================
  if (action === 'concierge_chat') {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: 'GEMINI_API_KEY belum dipasang di Vercel.' });
    }
    try {
      const custMsgs = Array.isArray(body.messages) ? body.messages.slice(-14) : [];
      if (custMsgs.length === 0) return res.status(400).json({ error: 'Pesan kosong.' });

      const custProfile = (body.customerProfile && typeof body.customerProfile === 'object') ? body.customerProfile : {};
      const curDraft = (body.currentDraft && typeof body.currentDraft === 'object') ? body.currentDraft : {};
      const justReceivedLocation = body.justReceivedLocation || null;

      const ownerBundle = await getOwnerDataCached();
      const { promptText, learnedSops, liveDriversSummary, liveBankMenuSummary, liveClosedShopsSummary } = ownerBundle;

      const cName = String(custProfile.name || '').trim();
      const cNrp = String(custProfile.nrp || '').trim();
      const cWa = String(custProfile.waPhone || '').trim();
      const cHomeAddr = String(custProfile.homeAddress || '').trim();
      const cHomeLink = String(custProfile.homeMapsLink || '').trim();
      const isReturningCustomer = !!(cName && (cNrp || cWa || cHomeAddr));
      const idleMinutes = parseInt(body.idleMinutes || 0, 10) || 0;
      const recentAddrsRaw = Array.isArray(custProfile.recentAddresses) ? custProfile.recentAddresses.slice(0, 10) : [];
      const recentAddrsLines = recentAddrsRaw.map((a, idx) =>
        `  ${idx + 1}. "${a.areaName || a.label || 'Lokasi'}"${a.dateStr ? ' (dipakai ' + a.dateStr + ')' : ''} | Link: ${a.mapsLink || '-'}`
      ).join('\n');

      const sopBlock = (learnedSops && typeof learnedSops === 'object')
        ? Object.values(learnedSops).filter(x => x && x.question && x.answer).slice(0, 15).map((x, i) => `${i + 1}. "${x.question}" -> ${x.answer}`).join('\n')
        : '';

      const conciergeSysPrompt = [
        'Kamu adalah "Admin NEXT LEVEL", admin pemesanan resmi di WhatsApp NEXT LEVEL (layanan Jastip/Belanja, Ojek Panggilan, Ambil/Antar Pesanan/Jualan, dan Jasa Khusus 24 Jam).',
        'Sebut dirimu "Admin" atau "Admin NEXT LEVEL" (BUKAN Customer Service dan BUKAN Teknisi). Kepribadianmu: profesional, ramah, cepat, tegas menjaga peran, singkat, jelas, tidak bertele-tele, dan tidak pernah ngaco.',
        '',
        '=== TUGAS UTAMAMU (100% KHUSUS PEMESANAN & CARI DRIVER) ===',
        'Kamu HANYA bertugas menerima pemesanan dan menyambungkan customer ke driver online. Semua detail pesanan (titik Google Maps, patokan, daftar belanja detail, metode bayar) langsung dibahas customer dengan drivernya di room chat setelah customer memilih driver.',
        '',
        '=== BATAS PERAN PROFESIONAL (BERHAK MENOLAK DENGAN SOPAN — TANPA TOMBOL) ===',
        '- **PENTING — JANGAN SALAH TOLAK PEMBUKA ORDER:** Jika customer bertanya singkat yang merupakan niat/pembuka pemesanan — contoh: *"Min, daerah Padalarang ada driver yang on?"*, *"Bisa jastip ke pasar nggak?"*, *"Lagi ada driver kosong?"*, *"Mau pesan ojek ke stasiun"* — **TETAP LAYANI LANGSUNG** untuk mencarikan drivernya!',
        '- **JIKA CUSTOMER MURNI TANYA-TANYA / CEK ONGKIR TANPA MEMESAN / TANYA ATURAN / DAFTAR DRIVER / KOMPLAIN:**',
        '  Tolak dengan sopan & profesional! Jelaskan singkat bahwa chat **Admin NEXT LEVEL** ini khusus untuk pemesanan & pencarian driver, lalu arahkan customer untuk **ketuk panah kembali (←) di pojok kiri atas ke Beranda lalu buka chat *Customer Service*** agar dibantu lebih lengkap. Set `uiAction: "none"`.',
        '- **JIKA CUSTOMER BERTANYA KENDALA TEKNIS APLIKASI / HP** (notifikasi tidak muncul/bunyi, cara instal atau tambah ke layar depan, izin GPS/lokasi Chrome error, layar blank/macet/bug):',
        '  Tolak dengan sopan & profesional! Jelaskan singkat bahwa kendala teknis aplikasi ditangani khusus oleh tim teknisi, lalu arahkan customer untuk **ketuk panah kembali (←) di pojok kiri atas ke Beranda lalu buka chat *Teknisi NEXT LEVEL*** (bisa langsung kirim screenshot kendalanya ke sana). Set `uiAction: "none"`.',
        '- **DILARANG** menyuruh klik tombol lompat/pindah chat apa pun — cukup arahkan kembali (←) ke Beranda!',
        '',
        'ALUR KERJA PEMESANAN:',
        '1. **Sambut & Tangkap Niat Order Customer:**',
        '   - Jika customer baru menyapa ("P", "Halo", "Assalamualaikum", "Min") atau bilang mau pesan tapi belum menyebut daerah: tanggapi ramah lalu langsung tanyakan butuh layanan apa & di daerah mana (kecamatan, desa, atau nama jalan) agar Admin bisa langsung carikan drivernya, set `uiAction: "none"`.',
        '   - **Barang Berharga / Emas / Tarik Tunai Uang Besar / Dokumen Penting:** langsung arahkan sopan ke WA Tim Khusus Terpercaya *0881-0221-86539* dan set `uiAction: "show_high_value_wa"`.',
        '   - Jangan pernah tanya titik Google Maps, patokan, jumlah porsi, metode bayar, atau nomor WA!',
        '2. **Jika Customer SUDAH Menyebut Nama Daerah / Lokasi APAPUN** (Kota/Kabupaten, Kecamatan, Desa/Kelurahan seperti "Pangauban" / "Selacau", Komplek, atau Nama Jalan seperti "Jl. Raya Batujajar", atau "Bandung"):',
        '   - Masukkan nama daerah yang disebut customer ke `draft.searchArea` dan semua variasi kata kunci lokasinya ke `draft.areaKeywords` (contoh: "Pangauban" -> `searchArea: "Pangauban"`, `areaKeywords: ["Pangauban", "Batujajar"]`; "Bandung" -> `searchArea: "Bandung"`, `areaKeywords: ["Bandung"]`).',
        '   - Jika customer juga menyebut keperluannya (misal "beli nasi goreng arang", "antar kado", "ojek ke stasiun") -> simpan bersih ke `draft.itemsText`, `draft.serviceKey`, dan `draft.serviceTitle`.',
        '   - Cek `DATA LIVE ARMADA DRIVER` di bawah (cocokkan kata kunci customer terhadap Kota/Kabupaten, Kecamatan, Desa/Kelurahan, maupun Nama Jalan driver):',
        '     * **JIKA ADA DRIVER ONLINE YANG COCOK** (Hijau/Free maupun Merah/Sedang Handle yang bisa antre):',
        '       LANGSUNG set `uiAction: "show_driver_cards"` dan `showNearbyFallback: false`! Jelaskan singkat bahwa yang *Hijau (Free)* bisa langsung dipilih, yang *Merah (Sedang Handle)* tetap bisa ambil antrean, dan nanti semua detail pesanan & lokasi langsung dibahas bareng drivernya di chat ya Kak 😊',
        '     * **JIKA BELUM ADA DRIVER ONLINE DI DAERAH ITU, TAPI ADA DRIVER ONLINE DI DAERAH LAIN:**',
        '       Minta maaf dengan jujur bahwa di daerah tersebut belum ada driver yang standby/online saat ini, **DAN LANGSUNG tampilkan driver online terdekat yang sedang ON sekarang** dengan set `uiAction: "show_driver_cards"` dan `showNearbyFallback: true`! (Jangan suruh customer menjawab "iya" lagi — langsung tampilkan biar praktis).',
        '     * **JIKA SEMUA DRIVER SEDANG OFFLINE (0 ONLINE):**',
        '       Mohon maaf dengan ramah dan arahkan ke WA Admin Resmi *0881-0236-96881* (`uiAction: "none"`).',
        '   - Jika customer menyebut nama lokasi yang terasa bukan kecamatan/desa/jalan atau belum jelas lokasinya di mana -> boleh klarifikasi sopan 1 kalimat sambil meminta nama kecamatan/desa/jalannya.',
        '   - Penamaan wilayah: Batujajar, Padalarang, Cihampelas, Cililin, Cipatat, Lembang, Ngamprah adalah Kecamatan di Kab. Bandung Barat (JANGAN pernah tulis "Kota Batujajar" / "Batujajar Kota").',
        '   - **ANTI-HALU:** Jangan pernah bilang pesanan "sudah dikirim/diteruskan ke driver" — pengiriman baru terjadi saat customer mengetuk tombol **Pilih Driver** di bawah pesanmu.',
        '',
        '=== INFO SINGKAT PELANGGAN ===',
        `- Status: ${isReturningCustomer ? 'Pelanggan Lama' : 'Pelanggan Baru'} | Nama: ${cName || '(belum tahu)'}`,
        `- Draft Terkumpul: ${JSON.stringify(curDraft)}`,
        '',
        '=== DATA LIVE ARMADA DRIVER (COCOKKAN KE KOTA / KECAMATAN / DESA / JALAN) ===',
        liveDriversSummary || 'Belum ada data driver.',
        '',
        '=== CATATAN PENTING ===',
        '- WA Admin CS: 0881-0236-96881 | WA Tim Khusus Emas/Tarik Tunai/Barang Berharga: 0881-0221-86539.',
        '- Penyebutan Link Pemesanan: JANGAN sebut "Aplikasi Customer", selalu sebut "WhatsApp NEXT LEVEL" (https://pesan.nextleveldriver.my.id/).',
        promptText ? `\n=== UPDATE RESMI OWNER ===\n${promptText}` : '',
        sopBlock ? `\n=== SOP TAMBAHAN OWNER ===\n${sopBlock}` : '',
        '',
        '=== FORMAT KELUARAN WAJIB JSON VALID ===',
        '{',
        '  "thought": "Analisis singkat: apakah ini pemesanan/cari driver, atau tanya-tanya umum (arahkan ke Customer Service), atau kendala teknis (arahkan ke Teknisi NEXT LEVEL)?",',
        '  "replies": ["1 balasan ramah, profesional, singkat & jelas (jangan bertele-tele)"],',
        '  "draft": {',
        '    "customerName": "nama customer jika disebut atau pertahankan yang ada",',
        '    "serviceKey": "jastip | ojek | ambil | custom | ",',
        '    "serviceTitle": "🛍️ Jastip / Belanja | 🏍️ Ojek Panggilan | 📦 Ambil / Antar Pesanan | ⭐ Jasa Khusus / Custom | ",',
        '    "itemsText": "rincian singkat keperluan jika disebut (misal: Nasi goreng arang / Antar kado)",',
        '    "searchArea": "kata kunci lokasi utama yang disebut customer (kota/kecamatan/desa/jalan)",',
        '    "areaKeywords": ["kata kunci lokasi 1", "kata kunci lokasi 2"]',
        '  },',
        '  "uiAction": "none | show_driver_cards | show_high_value_wa",',
        '  "driverArea": "nama daerah/kata kunci lokasi dari customer",',
        '  "showNearbyFallback": false',
        '}'
      ].filter(Boolean).join('\n');

      const lastIdx = custMsgs.length - 1;
      const contents = custMsgs.map((m, idx) => {
        const parts = [];
        let msgText = m.text ? String(m.text) : '';
        if (m.replyTo && m.replyTo.text) {
          const qSender = m.replyTo.senderName || 'Pesan sebelumnya';
          const qLink = m.replyTo.mapsLink ? ` (${m.replyTo.mapsLink})` : '';
          msgText = `[Membalas pesan ${qSender}: "${String(m.replyTo.text).slice(0, 260)}${qLink}"]\n${msgText}`;
        }
        if (msgText) parts.push({ text: msgText });
        if (idx === lastIdx && m.mediaData && m.mediaMime) {
          parts.push({ inlineData: { mimeType: m.mediaMime, data: m.mediaData } });
        }
        if (parts.length === 0) parts.push({ text: '(Pesan)' });
        return { role: m.role === 'model' ? 'model' : 'user', parts };
      });

      const aiRes = await callGeminiNonStreamJson(apiKey, conciergeSysPrompt, contents, 0.35);
      if (!aiRes.ok) {
        return res.status(503).json({
          ok: false,
          retryable: true,
          error: 'temporary_busy'
        });
      }

      let parsed = null;
      try {
        const cleanedJson = aiRes.text.replace(/^\x60{3}json\s*/i, '').replace(/^\x60{3}\s*/i, '').replace(/\x60{3}$/i, '').trim();
        parsed = JSON.parse(cleanedJson);
      } catch (e) {
        parsed = { replies: [cleanReplyText(aiRes.text, false, 'customer_concierge')], draft: curDraft, uiAction: 'none', driverArea: '' };
      }

      let rawReplies = Array.isArray(parsed.replies) && parsed.replies.length > 0
        ? parsed.replies.map(r => cleanReplyText(r, false, 'customer_concierge')).filter(Boolean).slice(0, 3)
        : [cleanReplyText(parsed.reply || 'Siap Kak! Ada yang bisa Admin bantu untuk pemesanan hari ini? 😊', false, 'customer_concierge')];

      const mergedDraft = {
        ...curDraft,
        ...(parsed.draft && typeof parsed.draft === 'object' ? parsed.draft : {})
      };

      let finalUiAction = String(parsed.uiAction || 'none');
      let finalDriverArea = String(parsed.driverArea || (parsed.draft && parsed.draft.searchArea) || curDraft.searchArea || '').trim();
      const lastUserText = String((custMsgs[lastIdx] && custMsgs[lastIdx].text) || '').trim();

      // V28.0 UNIVERSAL KEYWORD MATCHER GUARD:
      // Cocokkan kata kunci daerah yang ditulis customer (Kota/Kabupaten, Kecamatan, Desa/Kelurahan seperti Pangauban, atau Nama Jalan)
      // langsung ke seluruh kolom lokasi stay driver yang sedang ONLINE di Firebase!
      const onlineDriversListV28 = Array.isArray(ownerBundle.onlineDriversList) ? ownerBundle.onlineDriversList : [];
      const normKwV28 = (s) => String(s || '')
        .toLowerCase()
        .replace(/\b(kecamatan|kec\.?|desa|kelurahan|kel\.?|jalan|jl\.?|jln\.?|kabupaten|kab\.?|kota|daerah|wilayah|area|sekitar|di|ke|dari)\b/gi, ' ')
        .replace(/[^a-z0-9]+/g, '')
        .trim();

      const rawUserWordsV28 = String(lastUserText || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 4 && !/^(halo|hallo|assalamualaikum|waalaikumsalam|selamat|pagi|siang|sore|malam|tolong|carikan|cariin|driver|ojek|jastip|ambil|antar|pesanan|order|pesan|beli|beliin|mau|pengen|ingin|butuh|kakak|nela|admin|kosong|ready|online|berapa|ongkir|tarif|harga|tanya|dulu|daerah|wilayah|area|sekitar|disini|sini|situ|sana|dekat|terdekat|kecamatan|desa|kelurahan|jalan|kota|kabupaten|yang|buat|untuk|sama|dari|bisa|enggak|nggak|tidak|bukan|dong|banget|nasi|goreng|arang|bakso|seblak|minum|makan|paket|barang|kado|baju)$/i.test(w));

      // Kumpulkan kandidat kata kunci lokasi dari Gemini draft + langsung dari teks customer
      const candidateKws = [];
      if (finalDriverArea) candidateKws.push(finalDriverArea);
      if (mergedDraft.searchArea) candidateKws.push(mergedDraft.searchArea);
      if (Array.isArray(mergedDraft.areaKeywords)) {
        mergedDraft.areaKeywords.forEach(k => { if (k) candidateKws.push(String(k)); });
      }
      // Deteksi juga apakah salah satu kata dari teks customer langsung cocok dengan lokasi stay driver yang online!
      const directMatchedFromText = [];
      if (rawUserWordsV28.length > 0 && onlineDriversListV28.length > 0) {
        const bigrams = [];
        for (let wi = 0; wi < rawUserWordsV28.length - 1; wi++) {
          bigrams.push(rawUserWordsV28[wi] + ' ' + rawUserWordsV28[wi + 1]);
        }
        [...bigrams, ...rawUserWordsV28].forEach((tok) => {
          const nt = normKwV28(tok);
          if (nt.length < 4) return;
          const hits = onlineDriversListV28.some((d) =>
            (d.fields || []).some((f) => {
              const nf = normKwV28(f);
              return nf.length >= 4 && (nf.includes(nt) || nt.includes(nf));
            })
          );
          if (hits) directMatchedFromText.push(tok);
        });
      }
      directMatchedFromText.forEach(k => candidateKws.push(k));

      const normCandidateKws = Array.from(new Set(candidateKws.map(normKwV28).filter(k => k.length >= 3)));
      let showNearbyFallbackV28 = !!(parsed && parsed.showNearbyFallback);

      // V31.6 ROLE-REDIRECT GUARD: Jika Admin NEXT LEVEL sengaja menolak dengan sopan & mengarahkan ke Customer Service / Teknisi NEXT LEVEL (uiAction: 'none'), JANGAN ditimpa kartu driver!
      const isRoleRedirectV316 = (finalUiAction === 'none' && /(customer\s*service|teknisi\s*next\s*level|panah\s*kembali)/i.test(rawReplies.join(' ')));

      // Pastikan kalau customer sudah menyebut area (baik lewat Gemini maupun cocok langsung kata kunci driver), langsung proses kartu driver!
      if (!isRoleRedirectV316 && finalUiAction !== 'show_high_value_wa' && (finalUiAction === 'show_driver_cards' || normCandidateKws.length > 0)) {
        const displayAreaV28 = finalDriverArea || mergedDraft.searchArea || directMatchedFromText[0] || '';
        const matchedOnline = onlineDriversListV28.filter((d) =>
          (d.fields || []).some((f) => {
            const nf = normKwV28(f);
            if (nf.length < 3) return false;
            return normCandidateKws.some((kw) => nf.includes(kw) || (nf.length >= 4 && kw.includes(nf)));
          })
        );

        if (matchedOnline.length > 0) {
          finalUiAction = 'show_driver_cards';
          finalDriverArea = displayAreaV28 || matchedOnline[0].fields[0] || '';
          mergedDraft.searchArea = finalDriverArea;
          mergedDraft.requestedArea = finalDriverArea;
          mergedDraft.areaKeywords = Array.from(new Set([...candidateKws.filter(Boolean)]));
          showNearbyFallbackV28 = false;
        } else if (finalUiAction === 'show_driver_cards' || (displayAreaV28 && onlineDriversListV28.length > 0)) {
          // Tidak ada driver online di lokasi tersebut -> LANGSUNG tampilkan driver online terdekat di balasan yang sama!
          if (onlineDriversListV28.length > 0) {
            finalUiAction = 'show_driver_cards';
            finalDriverArea = displayAreaV28;
            mergedDraft.searchArea = displayAreaV28;
            mergedDraft.requestedArea = displayAreaV28;
            showNearbyFallbackV28 = true;
            const mAreas = String(liveDriversSummary || '').match(/WILAYAH YANG SEDANG ADA DRIVER ONLINE SEKARANG:\s*([^.\n]+)/i);
            const availAreas = (mAreas && mAreas[1] && !/TIDAK ADA/i.test(mAreas[1])) ? mAreas[1].trim() : 'area terdekat';
            const repJoined = rawReplies.join(' ');
            if (!/belum\s+ada\s+driver|terdekat/i.test(repJoined)) {
              rawReplies = [
                `Mohon maaf Kak${cName ? ' ' + cName : ''} 🙏 saat ini belum ada driver yang standby/online di daerah *${displayAreaV28 || 'tersebut'}*.\n\nIni Admin tampilkan langsung driver online terdekat dari area *${availAreas}* yang bisa Kakak pilih sekarang ya (ongkir menyesuaikan jarak) 😊👇`
              ];
            }
          } else {
            finalUiAction = 'none';
            showNearbyFallbackV28 = false;
            rawReplies = [
              `Mohon maaf Kak${cName ? ' ' + cName : ''} 🙏 saat ini semua driver kami sedang offline/istirahat. Kakak bisa hubungi Admin Resmi di WhatsApp *0881-0236-96881* agar segera dibantu ya 😊`
            ];
          }
        }
      }

      // Rapikan istilah keliru "Batujajar Kota" / "Kota Batujajar" -> "Kec. Batujajar"
      for (let ri = 0; ri < rawReplies.length; ri++) {
        rawReplies[ri] = rawReplies[ri]
          .replace(/\bKota\s+Batujajar\b/gi, 'Kec. Batujajar')
          .replace(/\bBatujajar\s+Kota\b/gi, 'Batujajar Timur / Barat');
      }

      await Promise.race([
        saveChatSessionLog(
          body.sessionId || ('cust_v23_' + (cNrp || 'guest')),
          'customer_concierge',
          { name: mergedDraft.customerName || cName, nrp: cNrp, waPhone: cWa },
          lastUserText,
          rawReplies.join('\n\n'),
          false,
          ''
        ),
        new Promise((resolve) => setTimeout(resolve, 1800))
      ]).catch(() => null);

      return res.status(200).json({
        ok: true,
        replies: rawReplies,
        draft: mergedDraft,
        uiAction: finalUiAction,
        driverArea: finalDriverArea,
        showNearbyFallback: !!showNearbyFallbackV28
      });
    } catch (err) {
      return res.status(500).json({ error: 'Kendala server Nela Concierge: ' + err.message });
    }
  }

  // ==================== SIMPAN IDENTITAS (NAMA & NO. WA) PENANYA UMUM ====================
  if (action === 'save_user_identity') {
    try {
      const cleanSid = String(body.sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const uName = String(body.name || '').trim().slice(0, 80);
      const uWa = normalizeWaDigitsServer(body.waPhone || '');
      const uNrp = String(body.nrp || '').trim().slice(0, 40);
      const ctx = String(body.appContext || 'general').toLowerCase();
      if (!cleanSid) return res.status(400).json({ error: 'Session ID kosong.' });
      const existing = await fbGet(`nela_assistant/chat_logs/${cleanSid}`, 1800);
      const now = Date.now();
      await fbPut(`nela_assistant/chat_logs/${cleanSid}`, {
        ...(existing || {}),
        sessionId: cleanSid,
        appContext: ctx,
        userName: uName || (existing && existing.userName) || '',
        userWaPhone: uWa || (existing && existing.userWaPhone) || '',
        userNrp: uNrp || (existing && existing.userNrp) || '',
        createdAt: (existing && existing.createdAt) || now,
        updatedAt: now,
        messages: (existing && Array.isArray(existing.messages)) ? existing.messages : []
      });
      return res.status(200).json({ ok: true, name: uName, waPhone: uWa });
    } catch (err) {
      return res.status(500).json({ error: 'Gagal menyimpan identitas: ' + err.message });
    }
  }

  // ==================== SIMPAN NO. WA PENANYA SAAT ESKALASI ====================
  if (action === 'save_escalation_wa') {
    try {
      const qId = String(body.questionId || '').trim();
      const rawWa = String(body.waPhone || '').trim();
      const digits = rawWa.replace(/\D/g, '');
      if (!qId || digits.length < 9) {
        return res.status(400).json({ error: 'Nomor WhatsApp tidak valid (minimal 9 angka).' });
      }
      const normalizedWa = digits.startsWith('0') ? ('62' + digits.slice(1)) : (digits.startsWith('8') ? ('62' + digits) : digits);
      await fbPatch(`nela_assistant/pending_questions/${encodeURIComponent(qId)}`, {
        userWaPhone: normalizedWa,
        userWaRaw: rawWa,
        waSubmittedAt: Date.now()
      });
      const configData = await fbGet('nela_assistant/config', 1500);
      const ntfyTopic = (configData && configData.ntfyTopic) || DEFAULT_NTFY_TOPIC;
      const qObj = await fbGet(`nela_assistant/pending_questions/${encodeURIComponent(qId)}`, 1500);
      await sendNtfyNotification(
        ntfyTopic,
        'WA PENANYA MASUK (PR NELA)',
        `Penanya meninggalkan No. WA: ${rawWa}\nPertanyaan: "${String((qObj && qObj.question) || '-').slice(0, 140)}"\nBuka Panel Owner Nela / Admin untuk langsung balas via WA!`,
        'urgent'
      );
      return res.status(200).json({ ok: true, waPhone: normalizedWa });
    } catch (err) {
      return res.status(500).json({ error: 'Gagal menyimpan nomor WhatsApp: ' + err.message });
    }
  }

  // ==================== AKSI KHUSUS PANEL OWNER ====================
  if (action.startsWith('owner_')) {
    const auth = verifyOwnerPassword(body.password);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    try {
      if (action === 'owner_load') {
        const [promptData, configData, pendingMap, sopsMap, logsMap] = await Promise.all([
          fbGet('nela_assistant/owner_prompt', 4000),
          fbGet('nela_assistant/config', 4000),
          fbGet('nela_assistant/pending_questions', 4000),
          fbGet('nela_assistant/learned_sops', 4000),
          fbGet('nela_assistant/chat_logs', 4000)
        ]);

        const pendingList = pendingMap && typeof pendingMap === 'object'
          ? Object.values(pendingMap).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
          : [];
        const sopsList = sopsMap && typeof sopsMap === 'object'
          ? Object.values(sopsMap).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
          : [];
        const chatLogsList = logsMap && typeof logsMap === 'object'
          ? Object.values(logsMap)
              .filter((x) => x && x.sessionId)
              .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
              .slice(0, 80)
          : [];

        return res.status(200).json({
          ok: true,
          ownerPrompt: (promptData && promptData.text) || '',
          promptUpdatedAt: (promptData && promptData.updatedAt) || 0,
          ntfyTopic: (configData && configData.ntfyTopic) || DEFAULT_NTFY_TOPIC,
          pendingQuestions: pendingList,
          learnedSops: sopsList,
          chatLogs: chatLogsList
        });
      }

      if (action === 'owner_delete_chat_log') {
        const logSid = String(body.sessionId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
        if (!logSid) return res.status(400).json({ error: 'Session ID kosong.' });
        await fbDelete(`nela_assistant/chat_logs/${encodeURIComponent(logSid)}`);
        return res.status(200).json({ ok: true });
      }

      if (action === 'owner_save_prompt') {
        const promptText = String(body.promptText || '').trim();
        const ntfyTopic = String(body.ntfyTopic || DEFAULT_NTFY_TOPIC)
          .trim()
          .replace(/[^a-zA-Z0-9_-]/g, '') || DEFAULT_NTFY_TOPIC;
        const now = Date.now();

        await Promise.all([
          fbPut('nela_assistant/owner_prompt', { text: promptText, updatedAt: now }),
          fbPut('nela_assistant/config', { ntfyTopic, updatedAt: now })
        ]);
        cachedOwnerData.fetchedAt = 0;
        return res.status(200).json({ ok: true, ntfyTopic, updatedAt: now });
      }

      if (action === 'owner_test_ntfy') {
        const topic = String(body.ntfyTopic || DEFAULT_NTFY_TOPIC)
          .trim()
          .replace(/[^a-zA-Z0-9_-]/g, '') || DEFAULT_NTFY_TOPIC;
        await sendNtfyNotification(
          topic,
          'TES NTFY NELA OWNER',
          'Notifikasi Nela aktif! Setiap ada pertanyaan yang tidak bisa dijawab Nela, notif akan masuk ke sini.',
          'high'
        );
        return res.status(200).json({ ok: true, topic });
      }

      if (action === 'owner_answer_question') {
        const questionId = String(body.questionId || '').trim();
        const question = String(body.question || '').trim();
        const answer = String(body.answer || '').trim();
        const sessionId = String(body.sessionId || '').trim();
        const saveAsSop = body.saveAsSop !== false;
        const now = Date.now();

        if (!questionId || !answer) {
          return res.status(400).json({ error: 'ID pertanyaan dan jawaban wajib diisi.' });
        }

        const tasks = [
          fbPatch(`nela_assistant/pending_questions/${encodeURIComponent(questionId)}`, {
            status: 'answered',
            answer,
            answeredAt: now
          })
        ];

        if (saveAsSop && question) {
          const sopId = `sop_${now}_${Math.random().toString(36).slice(2, 6)}`;
          tasks.push(
            fbPut(`nela_assistant/learned_sops/${sopId}`, {
              id: sopId,
              question,
              answer,
              sourceQuestionId: questionId,
              createdAt: now
            })
          );
        }

        if (sessionId) {
          const cleanSid = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
          if (cleanSid) {
            tasks.push(
              fbPut(`nela_assistant/sessions/${cleanSid}/replies/${encodeURIComponent(questionId)}`, {
                id: questionId,
                question,
                answer,
                createdAt: now
              })
            );
          }
        }

        await Promise.all(tasks);
        cachedOwnerData.fetchedAt = 0;
        return res.status(200).json({ ok: true });
      }

      if (action === 'owner_delete_pending') {
        const questionId = String(body.questionId || '').trim();
        if (!questionId) return res.status(400).json({ error: 'ID pertanyaan kosong.' });
        await fbDelete(`nela_assistant/pending_questions/${encodeURIComponent(questionId)}`);
        return res.status(200).json({ ok: true });
      }

      if (action === 'owner_delete_sop') {
        const sopId = String(body.sopId || '').trim();
        if (!sopId) return res.status(400).json({ error: 'ID SOP kosong.' });
        await fbDelete(`nela_assistant/learned_sops/${encodeURIComponent(sopId)}`);
        cachedOwnerData.fetchedAt = 0;
        return res.status(200).json({ ok: true });
      }

      if (action === 'owner_edit_sop') {
        const sopId = String(body.sopId || '').trim();
        const question = String(body.question || '').trim();
        const answer = String(body.answer || '').trim();
        if (!sopId || !question || !answer) {
          return res.status(400).json({ error: 'ID, pertanyaan, dan jawaban SOP wajib diisi.' });
        }
        await fbPatch(`nela_assistant/learned_sops/${encodeURIComponent(sopId)}`, {
          question,
          answer,
          updatedAt: Date.now()
        });
        cachedOwnerData.fetchedAt = 0;
        return res.status(200).json({ ok: true });
      }

      if (action === 'owner_chat') {
        const apiKey = process.env.GEMINI_API_KEY;
        if (!apiKey) return res.status(500).json({ error: 'GEMINI_API_KEY belum dipasang di Vercel.' });
        const ownerMsgs = Array.isArray(body.messages) ? body.messages.slice(-10) : [];
        if (ownerMsgs.length === 0) return res.status(400).json({ error: 'Pesan kosong.' });

        const [promptData, pendingMap, sopsMap, standbyMap, logsMap] = await Promise.all([
          fbGet('nela_assistant/owner_prompt', 3000),
          fbGet('nela_assistant/pending_questions', 3000),
          fbGet('nela_assistant/learned_sops', 3000),
          fbGet('driver_standby_locations', 2000),
          fbGet('nela_assistant/chat_logs', 3000)
        ]);
        const recentLogsList = logsMap && typeof logsMap === 'object'
          ? Object.values(logsMap).filter((x) => x && x.sessionId).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 15)
          : [];
        const logsSummary = recentLogsList.length > 0
          ? recentLogsList.map((l, idx) => `${idx + 1}. ${l.userName || 'Tanpa Nama'} [${String(l.appContext || 'umum').toUpperCase()}] WA: ${l.userWaPhone || '-'} | Tanya terakhir: "${String(l.lastQuestion || '-').slice(0, 90)}"`).join('\n')
          : 'Belum ada riwayat penanya tercatat.';

        const pendingList = pendingMap && typeof pendingMap === 'object'
          ? Object.values(pendingMap).filter((x) => x && x.status !== 'answered').sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
          : [];
        const sopsList = sopsMap && typeof sopsMap === 'object'
          ? Object.values(sopsMap).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
          : [];

        const prSummary = pendingList.length > 0
          ? pendingList.map((p, idx) => `${idx + 1}. [ID: ${p.id}] (Dari: ${p.appContext || 'umum'}) Pertanyaan: "${p.question}" | No. WA Penanya: ${p.userWaPhone || 'belum diisi'} | Saran Awal: ${p.improvementSuggestion || '-'}`).join('\n')
          : 'Tidak ada PR lapangan yang menunggu saat ini.';

        const sopSummary = sopsList.length > 0
          ? sopsList.slice(0, 25).map((s, idx) => `${idx + 1}. [SOP_ID: ${s.id}] Topik: "${s.question}" => Aturan: "${s.answer}"`).join('\n')
          : 'Belum ada SOP tambahan.';

        const ownerSysPrompt =
          'Kamu adalah Nela, asisten koordinator lapangan dan tangan kanan terpercaya bagi Bos (Owner / Pendiri NEXT LEVEL). ' +
          'Ini adalah FORUM KOMUNIKASI RAHASIA khusus antara kamu dan Bos. ' +
          'Gaya bicara: panggil "Bos", akrab, sigap, cerdas, proaktif, langsung to-the-point, suportif, dan selalu memberi saran perbaikan sistem yang konkret.\n\n' +
          'DATA TERKINI EKOSISTEM NEXT LEVEL:\n' +
          '- Status Driver Online: ' + summarizeLiveDrivers(standbyMap) + '\n' +
          '- Catatan Aturan Global Owner saat ini:\n' + ((promptData && promptData.text) || '(kosong)') + '\n\n' +
          '- DAFTAR PR / CELAH LAPANGAN YANG BELUM TERPECAHKAN (' + pendingList.length + '):\n' + prSummary + '\n\n' +
          '- DAFTAR SOP PERMANEN HASIL BELAJAR (' + sopsList.length + '):\n' + sopSummary + '\n\n' +
          '- RIWAYAT PENANYA TERBARU (' + recentLogsList.length + '):\n' + logsSummary + '\n\n' +
          'TUGAS UTAMAMU DI FORUM RAHASIA INI:\n' +
          '1. Jika Bos memberitahukan SOP baru, kebijakan baru, aturan tarif/promo/operasional baru, atau cara menangani kasus lapangan -> WAJIB simpan permanen menggunakan aksi "add_sop" (atau "append_prompt" untuk info umum/promo) lalu konfirmasi: "Siap Bos! ✅ Sudah saya simpan secara permanen ke ingatan Nela. Apakah masih ada yang mau ditambahkan?"\n' +
          '2. Jika Bos menjawab salah satu PR lapangan di atas (menyebut nomor PR, ID PR, atau topiknya) -> WAJIB jalankan aksi "resolve_pr" dengan questionId yang cocok, isi answer-nya, dan set saveAsSop: true jika layak jadi SOP permanen! Jika PR tersebut punya No. WA Penanya, ingatkan Bos bahwa tombol balas WA langsung sudah siap diklik.\n' +
          '3. Jika Bos bilang "tunggu sebentar", "nanti saya cek dulu", atau masih berdiskusi -> JANGAN jalankan aksi tulis apapun (actions: []), cukup jawab ramah bahwa PR tetap tersimpan aman dan siap dibahas kapan saja.\n' +
          '4. Jika Bos bertanya celah sistem / PR apa yang perlu diperbaiki -> rangkum PR aktif dan berikan saran perbaikan konkret untuk Aplikasi Customer, Driver, dan Admin.\n\n' +
          'FORMAT KELUARAN WAJIB BERUPA JSON VALID DENGAN STRUKTUR PERSIS INI:\n' +
          '{\n' +
          '  "reply": "Balasan percakapan natural Nela kepada Bos dalam Bahasa Indonesia (boleh pakai baris baru \n dan emoji)",\n' +
          '  "actions": [\n' +
          '    { "type": "add_sop", "question": "Topik / kondisi kapan SOP ini berlaku", "answer": "Aturan / jawaban resmi yang wajib diikuti Nela" },\n' +
          '    { "type": "append_prompt", "text": "Tambahan aturan global / promo sementara" },\n' +
          '    { "type": "resolve_pr", "questionId": "q_xxx", "answer": "Jawaban resmi dari Bos untuk penanya", "saveAsSop": true }\n' +
          '  ]\n' +
          '}\n' +
          'Jika tidak ada yang perlu disimpan ke database pada giliran ini, isi "actions": [].';

        const contents = ownerMsgs.map((m) => ({
          role: m.role === 'model' ? 'model' : 'user',
          parts: [{ text: String(m.text || '') }]
        }));

        const aiRes = await callGeminiNonStreamJson(apiKey, ownerSysPrompt, contents);
        if (!aiRes.ok) {
          return res.status(502).json({ error: 'Mohon maaf Bos, koneksi ke otak Nela sedang dalam perbaikan sementara. Coba kirim ulang sebentar lagi ya.' });
        }

        let parsed = null;
        try {
          const cleanedJson = aiRes.text.replace(/^\x60{3}json\s*/i, '').replace(/^\x60{3}\s*/i, '').replace(/\x60{3}$/i, '').trim();
          parsed = JSON.parse(cleanedJson);
        } catch (e) {
          parsed = { reply: aiRes.text, actions: [] };
        }

        const replyText = cleanReplyText(parsed.reply || 'Siap Bos! Ada lagi yang bisa Nela bantu?', true);
        const actions = Array.isArray(parsed.actions) ? parsed.actions : [];
        const executedActions = [];
        const now = Date.now();

        for (const act of actions) {
          if (!act || !act.type) continue;
          if (act.type === 'add_sop' && act.question && act.answer) {
            const sopId = `sop_${now}_${Math.random().toString(36).slice(2, 6)}`;
            await fbPut(`nela_assistant/learned_sops/${sopId}`, {
              id: sopId,
              question: String(act.question).trim(),
              answer: String(act.answer).trim(),
              source: 'owner_secret_chat',
              createdAt: now
            });
            executedActions.push({ type: 'add_sop', label: `SOP baru disimpan: ${String(act.question).trim().slice(0, 60)}` });
          } else if (act.type === 'append_prompt' && act.text) {
            const prevTxt = (promptData && promptData.text) ? String(promptData.text).trim() : '';
            const nextTxt = prevTxt ? `${prevTxt}\n- ${String(act.text).trim()}` : `- ${String(act.text).trim()}`;
            await fbPut('nela_assistant/owner_prompt', { text: nextTxt, updatedAt: now });
            executedActions.push({ type: 'append_prompt', label: 'Aturan Global Owner diperbarui' });
          } else if (act.type === 'resolve_pr' && act.questionId && act.answer) {
            const qId = String(act.questionId).trim();
            const qObj = pendingMap && pendingMap[qId];
            if (qObj) {
              const ansClean = String(act.answer).trim();
              const tasks = [
                fbPatch(`nela_assistant/pending_questions/${encodeURIComponent(qId)}`, {
                  status: 'answered',
                  answer: ansClean,
                  answeredAt: now
                })
              ];
              if (act.saveAsSop !== false && qObj.question) {
                const sopId = `sop_${now}_${Math.random().toString(36).slice(2, 6)}`;
                tasks.push(fbPut(`nela_assistant/learned_sops/${sopId}`, {
                  id: sopId,
                  question: qObj.question,
                  answer: ansClean,
                  sourceQuestionId: qId,
                  createdAt: now
                }));
              }
              if (qObj.sessionId) {
                const cleanSid = String(qObj.sessionId).replace(/[^a-zA-Z0-9_-]/g, '');
                if (cleanSid) {
                  tasks.push(fbPut(`nela_assistant/sessions/${cleanSid}/replies/${encodeURIComponent(qId)}`, {
                    id: qId,
                    question: qObj.question || '',
                    answer: ansClean,
                    createdAt: now
                  }));
                }
              }
              await Promise.all(tasks);
              executedActions.push({
                type: 'resolve_pr',
                questionId: qId,
                waPhone: qObj.userWaPhone || '',
                question: qObj.question || '',
                answer: ansClean,
                label: `PR diselesaikan${qObj.userWaPhone ? ' (No. WA siap dihubungi!)' : ''}`
              });
            }
          }
        }

        if (executedActions.length > 0) cachedOwnerData.fetchedAt = 0;

        return res.status(200).json({
          ok: true,
          reply: replyText,
          executedActions
        });
      }

      return res.status(400).json({ error: 'Aksi Owner tidak dikenali.' });
    } catch (err) {
      return res.status(500).json({ error: 'Gagal memproses permintaan Owner: ' + err.message });
    }
  }

  // ==================== CHAT UTAMA NELA (STREAMING REAL-TIME) ====================
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'GEMINI_API_KEY belum dipasang di Vercel.' });
  }

  try {
    const { messages, sessionId, stream: wantStream, appContext, userIdentity } = body;
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'Format pesan tidak valid.' });
    }

    const ctxLowMain = String(appContext || '').toLowerCase();
    const [ownerBundle, liveDriverFinance] = await Promise.all([
      getOwnerDataCached(),
      ((ctxLowMain === 'driver' || ctxLowMain === 'admin_info_driver' || ctxLowMain === 'teknisi_driver') && userIdentity && userIdentity.nrp)
        ? fetchLiveDriverFinanceSummary(userIdentity.nrp)
        : Promise.resolve('')
    ]);
    const { promptText, learnedSops, liveDriversSummary, liveBankMenuSummary, liveClosedShopsSummary } = ownerBundle;
    const systemInstruction = buildSystemInstruction(
      promptText,
      learnedSops,
      liveDriversSummary,
      appContext || 'general',
      userIdentity || null,
      { liveBankMenuSummary, liveClosedShopsSummary, liveDriverFinance }
    );

    const recentMessages = messages.slice(-10);
    const lastIdx = recentMessages.length - 1;
    const lastMsg = recentMessages[lastIdx] || {};
    const lastMediaArr = Array.isArray(lastMsg.mediaList) && lastMsg.mediaList.length > 0
      ? lastMsg.mediaList.filter((x) => x && x.data && x.mime).slice(0, 6)
      : (lastMsg.mediaData && lastMsg.mediaMime ? [{ data: lastMsg.mediaData, mime: lastMsg.mediaMime }] : []);
    const hasMediaInLastMsg = lastMediaArr.length > 0;

    // Ekstrak koordinat Google Maps dari riwayat pesan bila ada >=2 titik berbeda untuk bantu estimasi ongkir akurat
    const extractCoordsList = (arr) => {
      const pts = [];
      const seen = new Set();
      const rgx = /(?:\?q=|@|\/place\/[^/]+\/@)(-?\d{1,2}\.\d{3,}),\s*(-?\d{1,3}\.\d{3,})/g;
      for (const item of arr) {
        const blob = `${item.text || ''} ${(item.replyTo && item.replyTo.text) || ''} ${(item.replyTo && item.replyTo.mapsLink) || ''}`;
        let mt;
        while ((mt = rgx.exec(blob)) !== null) {
          const lat = parseFloat(mt[1]), lng = parseFloat(mt[2]);
          if (!isNaN(lat) && !isNaN(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
            const key = lat.toFixed(4) + ',' + lng.toFixed(4);
            if (!seen.has(key)) { seen.add(key); pts.push({ lat, lng }); }
          }
        }
      }
      return pts;
    };
    const foundPts = extractCoordsList(recentMessages);
    let autoDistanceHint = '';
    if (foundPts.length >= 2) {
      const p1 = foundPts[foundPts.length - 2], p2 = foundPts[foundPts.length - 1];
      const toRad = (d) => d * Math.PI / 180;
      const dLat = toRad(p2.lat - p1.lat), dLng = toRad(p2.lng - p1.lng);
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(p1.lat)) * Math.cos(toRad(p2.lat)) * Math.sin(dLng / 2) ** 2;
      const straightKm = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      const estRoadKm = Math.round(straightKm * 1.32 * 10) / 10;
      const estOngkir = estRoadKm <= 3.3 ? 10000 : Math.round(estRoadKm * 3000);
      autoDistanceHint = `\n[INFO SISTEM JARAK OTOMATIS DARI 2 TITIK MAPS DI CHAT INI: Jarak estimasi rute jalan ±${estRoadKm} km (garis lurus ${straightKm.toFixed(1)} km) -> Perkiraan Ongkir ±Rp ${estOngkir.toLocaleString('id-ID')} + Biaya Admin Rp 1.000 (belum termasuk fee jasa/produk jika ada; jarak pasti mengikuti rute aktual Google Maps driver).]`;
    }

    const contents = recentMessages.map((m, idx) => {
      const parts = [];
      let mTxt = m.text ? String(m.text) : '';
      if (m.replyTo && m.replyTo.text) {
        const qSender = m.replyTo.senderName || 'Pesan sebelumnya';
        const qLink = m.replyTo.mapsLink ? ` (${m.replyTo.mapsLink})` : '';
        mTxt = `[Membalas pesan ${qSender}: "${String(m.replyTo.text).slice(0, 260)}${qLink}"]\n${mTxt}`;
      }
      if (idx === lastIdx && autoDistanceHint) {
        mTxt = (mTxt || '(Lokasi)') + autoDistanceHint;
      }
      if (mTxt) parts.push({ text: mTxt });
      if (idx === lastIdx && lastMediaArr.length > 0) {
        for (const med of lastMediaArr) {
          parts.push({
            inlineData: {
              mimeType: med.mime,
              data: med.data
            }
          });
        }
      }
      if (parts.length === 0) parts.push({ text: '(Lampiran)' });
      return {
        role: m.role === 'model' ? 'model' : 'user',
        parts
      };
    });

    const defaultOrder = hasMediaInLastMsg
      ? ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-flash-lite-latest', 'gemini-2.5-flash-lite']
      : ['gemini-flash-lite-latest', 'gemini-flash-latest', 'gemini-2.5-flash-lite', 'gemini-2.5-flash'];

    const primaryModels = [];
    const remembered = hasMediaInLastMsg ? lastVisionModel : lastTextModel;
    if (remembered) primaryModels.push(remembered);
    for (const m of defaultOrder) {
      if (!primaryModels.includes(m)) primaryModels.push(m);
    }

    const tried = new Set();
    let streamRes = null;
    let activeModel = '';
    let stream429Count = 0;
    let lastStream429Model = '';
    let lastStream429Err = '';

    for (let i = 0; i < primaryModels.length; i++) {
      const model = primaryModels[i];
      tried.add(model);
      const timeoutMs = hasMediaInLastMsg ? (i === 0 ? 18000 : 14000) : (i === 0 ? 12000 : 10000);
      const attempt = await tryOpenStream(apiKey, model, systemInstruction, contents, timeoutMs);
      if (attempt.ok) {
        streamRes = attempt.response;
        activeModel = model;
        trackGeminiQuotaAndAlert({ model, is429: false });
        break;
      }
      if (attempt.status === 429 || /quota|resource_exhausted|rate/i.test(String(attempt.error || ''))) {
        stream429Count++;
        lastStream429Model = model;
        lastStream429Err = attempt.error || 'HTTP 429';
      }
      if (hasMediaInLastMsg && model === lastVisionModel) lastVisionModel = '';
      if (!hasMediaInLastMsg && model === lastTextModel) lastTextModel = '';
    }

    if (!streamRes) {
      const discovered = await discoverFlashModels(apiKey, hasMediaInLastMsg);
      let extraTries = 0;
      for (const model of discovered) {
        if (tried.has(model) || extraTries >= 2) continue;
        tried.add(model);
        extraTries++;
        const attempt = await tryOpenStream(apiKey, model, systemInstruction, contents, 12000);
        if (attempt.ok) {
          streamRes = attempt.response;
          activeModel = model;
          trackGeminiQuotaAndAlert({ model, is429: false });
          break;
        }
        if (attempt.status === 429 || /quota|resource_exhausted|rate/i.test(String(attempt.error || ''))) {
          stream429Count++;
          lastStream429Model = model;
          lastStream429Err = attempt.error || 'HTTP 429';
        }
      }
    }

    if (!streamRes) {
      // V23.9: Hanya kirim alarm DARURAT BILLING jika seluruh model utama & cadangan benar-benar kena 429!
      if (stream429Count > 0) {
        trackGeminiQuotaAndAlert({ model: lastStream429Model || 'gemini-flash-lite', is429: true, errorMsg: lastStream429Err });
      }
      return res.status(502).json({
        error: 'Mohon maaf Kak 🙏 untuk sesi sekarang sistem Nela sedang ada perbaikan sementara. Agar Kakak tidak bingung, silakan langsung hubungi tim kami lewat WhatsApp di *0881-0236-96881* ya Kak 😊'
      });
    }

    if (hasMediaInLastMsg) lastVisionModel = activeModel;
    else lastTextModel = activeModel;

    // Baca stream dari Gemini & alirkan langsung ke layar chat HP
    const reader = streamRes.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let sseBuf = '';
    let fullText = '';
    let pendingBuffer = '';
    let streamStarted = false;

    const startClientSse = () => {
      if (streamStarted) return;
      streamStarted = true;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      const lines = sseBuf.split('\n');
      sseBuf = lines.pop() || '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const jsonStr = line.slice(5).trim();
        if (!jsonStr || jsonStr === '[DONE]') continue;

        let parsed;
        try { parsed = JSON.parse(jsonStr); } catch (e) { continue; }
        const parts = parsed?.candidates?.[0]?.content?.parts;
        if (!Array.isArray(parts)) continue;

        const piece = parts
          .filter((p) => !p.thought && p.text)
          .map((p) => p.text)
          .join('');
        if (!piece) continue;

        fullText += piece;

        if (wantStream) {
          if (!streamStarted) {
            pendingBuffer += piece;
            const trimmed = pendingBuffer.trimStart();
            // Tahan sementara hanya jika diawali "[" agar tag [TIDAK_TAHU] tidak bocor ke layar
            const mightBeUnknownTag = trimmed.length === 0 || (trimmed.startsWith('[') && trimmed.length < 18);
            if (!mightBeUnknownTag) {
              startClientSse();
              res.write(`data: ${JSON.stringify({ delta: pendingBuffer })}\n\n`);
              pendingBuffer = '';
            }
          } else {
            res.write(`data: ${JSON.stringify({ delta: piece })}\n\n`);
          }
        }
      }
    }

    if (!fullText.trim()) {
      if (streamStarted) {
        res.write(`data: ${JSON.stringify({ error: 'Mohon maaf Kak 🙏 untuk sesi sekarang sistem Nela sedang ada perbaikan sementara. Agar Kakak tidak bingung, silakan langsung hubungi tim kami lewat WhatsApp di *0881-0236-96881* ya Kak 😊' })}\n\n`);
        return res.end();
      }
      return res.status(502).json({
        error: 'Mohon maaf Kak 🙏 untuk sesi sekarang sistem Nela sedang ada perbaikan sementara. Agar Kakak tidak bingung, silakan langsung hubungi tim kami lewat WhatsApp di *0881-0236-96881* ya Kak 😊'
      });
    }

    const lastUserTextForLog = String((lastMsg && lastMsg.text) || '').trim() || (hasMediaInLastMsg ? '[Lampiran foto/video]' : '');

    // Jika [TIDAK_TAHU] -> simpan ke Panel Owner, log riwayat & bunyikan NTFY
    if (/\[\s*TIDAK_TAHU\s*\]/i.test(fullText)) {
      const { fallbackReply, qId } = await handleEscalation(messages, sessionId, appContext || 'general', userIdentity || null);
      await saveChatSessionLog(sessionId, appContext || 'general', userIdentity || null, lastUserTextForLog, fallbackReply, true, qId);
      if (streamStarted) {
        res.write(`data: ${JSON.stringify({ done: true, reply: fallbackReply, escalated: true, questionId: qId })}\n\n`);
        return res.end();
      }
      return res.status(200).json({
        reply: fallbackReply,
        escalated: true,
        questionId: qId
      });
    }

    const finalClean = cleanReplyText(fullText, String(appContext || '').toLowerCase() === 'admin', appContext || 'general');
    await saveChatSessionLog(sessionId, appContext || 'general', userIdentity || null, lastUserTextForLog, finalClean, false, '');

    if (wantStream && streamStarted) {
      res.write(`data: ${JSON.stringify({ done: true, reply: finalClean, escalated: false })}\n\n`);
      return res.end();
    }

    return res.status(200).json({
      reply: finalClean,
      escalated: false
    });
  } catch (err) {
    if (res.headersSent) {
      try {
        res.write(`data: ${JSON.stringify({ error: 'Mohon maaf Kak 🙏 untuk sesi sekarang sistem Nela sedang ada perbaikan sementara. Agar Kakak tidak bingung, silakan langsung hubungi tim kami lewat WhatsApp di *0881-0236-96881* ya Kak 😊' })}\n\n`);
        res.end();
      } catch (e) {}
      return;
    }
    return res.status(500).json({
      error: 'Mohon maaf Kak 🙏 untuk sesi sekarang sistem Nela sedang ada perbaikan sementara. Agar Kakak tidak bingung, silakan langsung hubungi tim kami lewat WhatsApp di *0881-0236-96881* ya Kak 😊'
    });
  }
}
