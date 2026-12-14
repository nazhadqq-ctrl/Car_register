const express = require('express');
const session = require('express-session');
const path = require('path');
const http = require('http');
const https = require('https');
const fs = require('fs');
const crypto = require('crypto');
const vm = require('vm');
const { getPool, getPool90, sql } = require('./db');

// Load security.js with full self-contained fallback so legacy auto-updaters (which don't fetch new files yet) NEVER crash on startup!
function createFallbackSecurity() {
    const loadDotEnv = (envFilePath = path.join(__dirname, '.env')) => {
        try {
            if (!fs.existsSync(envFilePath)) return;
            for (const rawLine of fs.readFileSync(envFilePath, 'utf8').split(/\r?\n/)) {
                const line = rawLine.trim();
                if (!line || line.startsWith('#')) continue;
                const eqIdx = line.indexOf('=');
                if (eqIdx <= 0) continue;
                const key = line.slice(0, eqIdx).trim();
                let val = line.slice(eqIdx + 1).trim();
                if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
                if (!(key in process.env)) process.env[key] = val;
            }
        } catch (e) { }
    };
    const getSecurityDataDir = (subDir = '') => {
        const base = process.env.TRAFFICCHECK_DATA_DIR || (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'TrafficCheck') : path.join(__dirname, '.tc_data'));
        const full = subDir ? path.join(base, subDir) : base;
        try { if (!fs.existsSync(full)) fs.mkdirSync(full, { recursive: true }); return full; }
        catch (e) { const fb = subDir ? path.join(__dirname, '.tc_data', subDir) : path.join(__dirname, '.tc_data'); if (!fs.existsSync(fb)) fs.mkdirSync(fb, { recursive: true }); return fb; }
    };
    const auditLog = (event, details = {}) => {
        try {
            const logPath = path.join(getSecurityDataDir('logs'), 'security-audit.jsonl');
            fs.appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), event, ...details }) + '\n', 'utf8');
        } catch (e) { }
    };
    const isManagerUser = (user) => {
        if (!user || typeof user !== 'object') return false;
        const perm = String(user.permission || '').trim().toUpperCase();
        return Boolean(perm === 'MANAGER' || perm === 'ADMIN' || String(user.place || '').trim() === '*' || String(user.username || '').trim() === '9');
    };
    const requireManager = (req, res, next) => {
        if (!req.session || !req.session.user) return res.status(401).json({ success: false, message: 'تکایە سەرەتا بچۆ ژوورەوە' });
        if (!isManagerUser(req.session.user)) {
            auditLog('RBAC_DENIED', { user: req.session.user.username, method: req.method, path: req.originalUrl, ip: req.ip });
            return res.status(403).json({ success: false, message: 'دەسەڵاتی بەڕێوەبەر پێویستە بۆ ئەم کردارە' });
        }
        return next();
    };
    const securityHeadersMiddleware = (req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
        res.setHeader('X-XSS-Protection', '0');
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self' about: blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'");
        if (req.path.startsWith('/api/') || req.path === '/index.html' || req.path === '/') {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        }
        next();
    };
    const createHostGuard = (port) => {
        const allowed = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, 'localhost', '127.0.0.1', '[::1]']);
        if (process.env.ALLOWED_HOSTS) process.env.ALLOWED_HOSTS.split(',').map(h => h.trim().toLowerCase()).filter(Boolean).forEach(h => allowed.add(h));
        return (req, res, next) => {
            const host = String(req.headers.host || '').trim().toLowerCase();
            if (!host || !allowed.has(host)) return res.status(403).json({ success: false, message: 'داواکاری ڕێگەپێنەدراو (Host)' });
            next();
        };
    };
    const createCsrfGuard = (port) => {
        const allowed = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`]);
        if (process.env.ALLOWED_ORIGINS) process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim().toLowerCase()).filter(Boolean).forEach(o => allowed.add(o));
        const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
        return (req, res, next) => {
            if (SAFE.has(req.method.toUpperCase())) return next();
            if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') return res.status(403).json({ success: false, message: 'هەوڵی داواکاری دەرەکی بلۆک کرا (CSRF)' });
            const origin = String(req.headers.origin || '').trim().toLowerCase();
            if (origin) return allowed.has(origin) ? next() : res.status(403).json({ success: false, message: 'سەرچاوەی داواکاری ڕێگەپێنەدراوە (Origin)' });
            const ref = String(req.headers.referer || '').trim().toLowerCase();
            if (ref) {
                try { if (!allowed.has(new URL(ref).origin.toLowerCase())) return res.status(403).json({ success: false, message: 'سەرچاوەی داواکاری ڕێگەپێنەدراوە (Referer)' }); }
                catch (e) { return res.status(403).json({ success: false, message: 'داواکاری نادروستە' }); }
            }
            next();
        };
    };
    const createRateLimiter = ({ windowMs, maxRequests, keyFn, message, eventName }) => {
        const store = new Map();
        const t = setInterval(() => { const now = Date.now(); for (const [k, v] of store.entries()) if (now > v.resetAt) store.delete(k); }, 5 * 60 * 1000);
        if (t.unref) t.unref();
        return {
            middleware(req, res, next) {
                const now = Date.now(); const key = keyFn(req);
                let rec = store.get(key);
                if (!rec || now > rec.resetAt) { rec = { count: 0, resetAt: now + windowMs }; store.set(key, rec); }
                rec.count += 1;
                if (rec.count > maxRequests) {
                    const retrySec = Math.max(1, Math.ceil((rec.resetAt - now) / 1000));
                    res.setHeader('Retry-After', String(retrySec));
                    auditLog(eventName || 'RATE_LIMIT_EXCEEDED', { key, ip: req.ip, path: req.originalUrl });
                    return res.status(429).json({ success: false, message: message || `داواکاری زۆر کراوە، تکایە پاش ${retrySec} چرکە هەوڵبدەرەوە` });
                }
                next();
            },
            recordFailure(key) {
                const now = Date.now(); let rec = store.get(key);
                if (!rec || now > rec.resetAt) { rec = { count: 0, resetAt: now + windowMs }; store.set(key, rec); }
                rec.count += 1; return rec;
            },
            isBlocked(key) {
                const now = Date.now(); const rec = store.get(key);
                if (!rec) return { blocked: false, retrySec: 0 };
                if (now > rec.resetAt) { store.delete(key); return { blocked: false, retrySec: 0 }; }
                return rec.count >= maxRequests ? { blocked: true, retrySec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000)) } : { blocked: false, retrySec: 0 };
            },
            reset(key) { store.delete(key); }
        };
    };
    const escapeLike = (val) => String(val || '').replace(/[\[%_]/g, '[$&]');
    const generateSessionSecret = () => (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 24) ? process.env.SESSION_SECRET : crypto.randomBytes(32).toString('hex');
    const sendSafeError = (res, err, publicMessage = 'هەڵەیەکی ناوخۆیی سێرڤەر ڕوویدا', status = 500) => {
        if (err) console.error(`[SAFE ERROR ${status}]`, err.message || err);
        return res.status(status).json({ success: false, message: publicMessage, error: publicMessage });
    };
    const atomicWriteFileSync = (targetPath, data, encoding = 'utf8') => {
        const dir = path.dirname(targetPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmpPath, data, encoding);
        fs.renameSync(tmpPath, targetPath);
    };
    return { loadDotEnv, getSecurityDataDir, auditLog, isManagerUser, requireManager, securityHeadersMiddleware, createHostGuard, createCsrfGuard, createRateLimiter, escapeLike, generateSessionSecret, sendSafeError, atomicWriteFileSync };
}

let _sec;
try {
    _sec = require('./security');
} catch (e) {
    console.warn('⚠️ security.js not found locally — using built-in security shield.');
    _sec = createFallbackSecurity();
}

const {
    loadDotEnv,
    getSecurityDataDir,
    auditLog,
    isManagerUser,
    requireManager,
    securityHeadersMiddleware,
    createHostGuard,
    createCsrfGuard,
    createRateLimiter,
    escapeLike,
    generateSessionSecret,
    sendSafeError,
    atomicWriteFileSync
} = _sec;

loadDotEnv();

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '127.0.0.1';

// ─── CYBERSECURITY HARDENING LAYER ──────────────────────────────────────
app.disable('x-powered-by');
app.use(securityHeadersMiddleware);
app.use(createHostGuard(PORT));
app.use(createCsrfGuard(PORT));

app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));
app.use(session({
    name: 'tc.sid',
    secret: generateSessionSecret(),
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        sameSite: 'strict',
        maxAge: 8 * 60 * 60 * 1000 // 8 hours
    }
}));

// Rate limiters (Brute-force & API flood protection)
const loginFailureTracker = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 10,
    keyFn: (req) => `${req.ip}:${String(req.body?.username || '').trim().toLowerCase()}`,
    message: 'هەوڵی هەڵەی چوونەژوورەوە زۆر بووە، تکایە ١٥ خولەک دواتر هەوڵبدەرەوە',
    eventName: 'LOGIN_LOCKOUT'
});

const apiFloodLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    maxRequests: 300,
    keyFn: (req) => req.ip || 'local',
    message: 'داواکاری زۆر خێرا کراوە، تکایە چرکەیەک چاوەڕێ بکە',
    eventName: 'API_FLOOD_BLOCKED'
});

const usersListLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 60,
    keyFn: (req) => req.ip || 'local',
    message: 'داواکاری زۆر کراوە، تکایە دواتر هەوڵبدەرەوە',
    eventName: 'USERS_ENUM_THROTTLED'
});

app.use('/api/', apiFloodLimiter.middleware);

// ─── WORKING HOURS SCHEDULE & INTERNET TIME ENFORCEMENT ─────────────────
const DEFAULT_WORK_HOURS_SCHEDULE = [
    { DayOfWeek: 6, DayName: 'شەممە', EndTime: null, IsHoliday: true },
    { DayOfWeek: 0, DayName: 'یەک شەممە', EndTime: '13:00', IsHoliday: false },
    { DayOfWeek: 1, DayName: 'دوو شەممە', EndTime: '13:00', IsHoliday: false },
    { DayOfWeek: 2, DayName: 'سێ شەممە', EndTime: '13:00', IsHoliday: false },
    { DayOfWeek: 3, DayName: 'چوار شەممە', EndTime: '13:00', IsHoliday: false },
    { DayOfWeek: 4, DayName: 'پێنج شەممە', EndTime: '12:00', IsHoliday: false },
    { DayOfWeek: 5, DayName: 'هەینی', EndTime: null, IsHoliday: true }
];

let syncedBaseEpochMs = null;
let syncedBaseMonoMs = 0;
let internetTimeSource = 'untrusted';
let internetSyncInFlight = null;

let cachedWorkSchedule = null;
let lastScheduleFetchAt = 0;
let workScheduleSource = 'default-fallback';
let autoCreateAttempted = false;

async function syncInternetTime(force = false) {
    const monoNow = performance.now();
    if (!force && syncedBaseEpochMs !== null && (monoNow - syncedBaseMonoMs) < 3 * 60 * 1000) {
        return { epochMs: syncedBaseEpochMs + (monoNow - syncedBaseMonoMs), source: internetTimeSource };
    }
    if (internetSyncInFlight) return internetSyncInFlight;

    internetSyncInFlight = (async () => {
        const recordTrustedTime = (epochMs, source) => {
            syncedBaseEpochMs = epochMs;
            syncedBaseMonoMs = performance.now();
            internetTimeSource = source;
            return { epochMs, source };
        };

        const tryHeadDate = async (url) => {
            const c = new AbortController();
            const t = setTimeout(() => c.abort(), 2500);
            try {
                const r = await fetch(url, { method: 'HEAD', signal: c.signal });
                clearTimeout(t);
                const hdrDate = r.headers.get('date');
                if (hdrDate) {
                    const parsed = new Date(hdrDate);
                    if (!isNaN(parsed.getTime())) {
                        return parsed.getTime();
                    }
                }
            } catch (_) {
                clearTimeout(t);
            }
            return null;
        };

        try {
            const c1 = new AbortController();
            const t1 = setTimeout(() => c1.abort(), 2500);
            try {
                const r1 = await fetch('https://timeapi.io/api/time/current/zone?timeZone=Asia/Baghdad', { signal: c1.signal });
                clearTimeout(t1);
                if (r1.ok) {
                    const data = await r1.json();
                    if (data && data.dateTime) {
                        const isoStr = data.dateTime.endsWith('Z') || data.dateTime.includes('+') ? data.dateTime : `${data.dateTime}+03:00`;
                        const parsed = new Date(isoStr);
                        if (!isNaN(parsed.getTime())) {
                            return recordTrustedTime(parsed.getTime(), 'internet');
                        }
                    }
                }
            } catch (_) {
                clearTimeout(t1);
            }

            const googleMs = await tryHeadDate('https://www.google.com');
            if (googleMs !== null) {
                return recordTrustedTime(googleMs, 'internet');
            }

            const cfMs = await tryHeadDate('https://www.cloudflare.com');
            if (cfMs !== null) {
                return recordTrustedTime(cfMs, 'internet');
            }

            // Secondary trusted source: remote central SQL Server clock (never user's PC clock)
            try {
                const pool = await getPool();
                const dbRes = await pool.request().query("SELECT DATEDIFF_BIG(millisecond, '1970-01-01T00:00:00Z', SYSUTCDATETIME()) AS utc_ms");
                const utcMs = Number(dbRes.recordset && dbRes.recordset[0] && dbRes.recordset[0].utc_ms);
                if (Number.isFinite(utcMs) && utcMs > 0) {
                    return recordTrustedTime(utcMs, 'sql-server');
                }
            } catch (_) { }
        } catch (_) { }

        // If last trusted sync is older than 30 minutes and all remote sources failed, mark untrusted
        if (syncedBaseEpochMs !== null && (performance.now() - syncedBaseMonoMs) > 30 * 60 * 1000) {
            syncedBaseEpochMs = null;
            internetTimeSource = 'untrusted';
        }
        return { epochMs: null, source: internetTimeSource };
    })();

    try {
        return await internetSyncInFlight;
    } finally {
        internetSyncInFlight = null;
    }
}

async function getEffectiveInternetNow() {
    const monoNow = performance.now();
    if (syncedBaseEpochMs === null || (monoNow - syncedBaseMonoMs) >= 3 * 60 * 1000) {
        await syncInternetTime(false);
    }
    if (syncedBaseEpochMs !== null) {
        return {
            date: new Date(syncedBaseEpochMs + (performance.now() - syncedBaseMonoMs)),
            source: internetTimeSource,
            trusted: true
        };
    }
    return {
        date: new Date(),
        source: 'untrusted',
        trusted: false
    };
}

function getBaghdadTimeParts(dateObj) {
    const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Baghdad',
        weekday: 'short',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23'
    });
    const parts = {};
    for (const p of fmt.formatToParts(dateObj)) {
        if (p.type !== 'literal') parts[p.type] = p.value;
    }
    const hour = parseInt(parts.hour, 10) % 24;
    const minute = parseInt(parts.minute, 10);
    const second = parseInt(parts.second, 10);
    const dayOfWeek = weekdayMap[parts.weekday] !== undefined ? weekdayMap[parts.weekday] : dateObj.getDay();
    return {
        dayOfWeek,
        year: parts.year,
        month: parts.month,
        day: parts.day,
        dateStr: `${parts.year}-${parts.month}-${parts.day}`,
        hour,
        minute,
        second,
        timeStr: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
        timeFullStr: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`
    };
}

async function getWorkHoursSchedule() {
    const nowMs = Date.now();
    if (cachedWorkSchedule && (nowMs - lastScheduleFetchAt) < 60 * 1000) {
        return { schedule: cachedWorkSchedule, source: workScheduleSource };
    }
    try {
        const pool = await getPool();
        const result = await pool.request().query(`
            SELECT DayOfWeek, DayName, EndTime, IsHoliday
            FROM dbo.Tbl_WorkHours
            ORDER BY CASE WHEN DayOfWeek = 6 THEN 0 ELSE DayOfWeek + 1 END
        `);
        if (result.recordset && result.recordset.length > 0) {
            cachedWorkSchedule = result.recordset.map(r => ({
                DayOfWeek: Number(r.DayOfWeek),
                DayName: String(r.DayName || '').trim(),
                EndTime: r.EndTime ? String(r.EndTime).trim() : null,
                IsHoliday: Boolean(r.IsHoliday)
            }));
            lastScheduleFetchAt = nowMs;
            workScheduleSource = 'database';
            return { schedule: cachedWorkSchedule, source: workScheduleSource };
        }
    } catch (err) {
        const msg = String(err && err.message || '');
        if (!autoCreateAttempted && /Invalid object name/i.test(msg)) {
            autoCreateAttempted = true;
            try {
                const pool = await getPool();
                await pool.request().query(`
                    IF OBJECT_ID('dbo.Tbl_WorkHours', 'U') IS NULL
                    BEGIN
                        CREATE TABLE dbo.Tbl_WorkHours (
                            DayOfWeek INT NOT NULL PRIMARY KEY,
                            DayName NVARCHAR(50) NOT NULL,
                            EndTime VARCHAR(5) NULL,
                            IsHoliday BIT NOT NULL DEFAULT 0
                        );
                        INSERT INTO dbo.Tbl_WorkHours (DayOfWeek, DayName, EndTime, IsHoliday) VALUES
                            (6, N'شەممە', NULL, 1),
                            (0, N'یەک شەممە', '13:00', 0),
                            (1, N'دوو شەممە', '13:00', 0),
                            (2, N'سێ شەممە', '13:00', 0),
                            (3, N'چوار شەممە', '13:00', 0),
                            (4, N'پێنج شەممە', '12:00', 0),
                            (5, N'هەینی', NULL, 1);
                    END
                `);
                lastScheduleFetchAt = 0;
                return getWorkHoursSchedule();
            } catch (_) {
                console.warn('⚠️ Tbl_WorkHours not found in DB (NA lacks CREATE TABLE); using default schedule. Run create_work_hours_table.sql as DB admin.');
            }
        }
    }

    cachedWorkSchedule = DEFAULT_WORK_HOURS_SCHEDULE;
    lastScheduleFetchAt = nowMs;
    workScheduleSource = 'default-fallback';
    return { schedule: cachedWorkSchedule, source: workScheduleSource };
}

async function evaluateWorkHoursStatus() {
    const [{ date: nowDate, source: timeSource, trusted: timeTrusted }, { schedule, source: scheduleSource }] = await Promise.all([
        getEffectiveInternetNow(),
        getWorkHoursSchedule()
    ]);

    const parts = getBaghdadTimeParts(nowDate);
    const todayRule = schedule.find(r => r.DayOfWeek === parts.dayOfWeek)
        || DEFAULT_WORK_HOURS_SCHEDULE.find(r => r.DayOfWeek === parts.dayOfWeek);

    let isLocked = false;
    let reason = 'active';
    let message = '';

    if (!timeTrusted) {
        isLocked = true;
        reason = 'untrusted_time';
        message = 'نەتوانرا کاتی ڕاستەقینە لە ئینتەرنێت یان سێرڤەری ناوەندی وەربگیرێت. سیستەم متمانە بە کاتی کۆمپیوتەری بەکارهێنەر ناکات و تا گەڕانەوەی ئینتەرنێت ڕاگیراوە.';
    } else if (todayRule && todayRule.IsHoliday) {
        isLocked = true;
        reason = 'holiday';
        message = `ئەمڕۆ (${todayRule.DayName}) پشووە و کاتی دەوام ڕاگیراوە. سیستەم لە ئێستادا کار ناکات، تکایە کارەکان بۆ بەیانی تەواو بکەن.`;
    } else if (todayRule && todayRule.EndTime) {
        const m = /^(\d{1,2}):(\d{2})$/.exec(todayRule.EndTime);
        if (m) {
            const endHour = parseInt(m[1], 10);
            const endMin = parseInt(m[2], 10);
            const nowTotal = parts.hour * 60 + parts.minute;
            const endTotal = endHour * 60 + endMin;
            if (nowTotal >= endTotal) {
                isLocked = true;
                reason = 'after_hours';
                message = `کاتی دەوام بۆ ڕۆژی ${todayRule.DayName} (تا کاتژمێر ${todayRule.EndTime}) کۆتایی هاتووە و سیستەم ڕاگیراوە. تکایە کارەکان بۆ بەیانی تەواو بکەن.`;
            }
        }
    }

    return {
        isLocked,
        reason,
        message,
        dayOfWeek: parts.dayOfWeek,
        dayName: todayRule ? todayRule.DayName : '',
        endTime: todayRule ? todayRule.EndTime : null,
        isHoliday: todayRule ? Boolean(todayRule.IsHoliday) : false,
        currentDate: parts.dateStr,
        currentTime: parts.timeStr,
        currentTimeFull: parts.timeFullStr,
        timeSource,
        scheduleSource,
        schedule
    };
}

const WORK_HOURS_EXEMPT_PATHS = new Set([
    '/system/work-hours',
    '/system/version',
    '/internet-date',
    '/me',
    '/logout',
    '/users',
    '/login'
]);

app.use('/api/', async (req, res, next) => {
    if (WORK_HOURS_EXEMPT_PATHS.has(req.path)) return next();
    if (req.session && req.session.user && isManagerUser(req.session.user)) return next();
    try {
        const status = await evaluateWorkHoursStatus();
        if (status.isLocked) {
            return res.status(423).json({
                success: false,
                workHoursLocked: true,
                message: status.message,
                workHours: status
            });
        }
    } catch (err) {
        console.error('Work hours check error:', err);
    }
    next();
});

// ─── KURDISH / ARABIC BARCODE KEYBOARD DECODER ─────────────────────────
const kurdishBarcodeKeyMap = {
    'ب': 'B', 'ن': 'N', 'ل': 'L', 'ڵ': 'L', 'م': 'M', 'ت': 'T', 'د': 'D',
    'ه': 'H', 'ف': 'F', 'ک': 'K', 'ك': 'K', 'گ': 'G', 'ژ': 'J', 'چ': 'C',
    'پ': 'P', 'ڤ': 'V', 'ۆ': 'O', 'ە': 'E', 'ێ': 'E', 'ڕ': 'R', 'ر': 'R',
    'و': 'W', 'ق': 'Q', 'خ': 'X', 'ز': 'Z', 'س': 'S', 'ا': 'A', 'آ': 'A',
    'ی': 'Y', 'ي': 'Y', 'ش': 'A', 'ث': 'E', 'ع': 'U', 'ص': 'S', 'ض': 'D',
    'ط': 'T', 'ظ': 'Z', 'غ': 'G', 'ح': 'H', 'ج': 'P', 'ة': 'M', 'ء': 'X',
    'ئ': 'Z', 'ؤ': 'W', 'ى': 'Y'
};
function decodeKurdishBarcode(str) {
    if (!str) return '';
    let s = String(str).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
        .replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
    s = s.replace(/[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/g, ch => kurdishBarcodeKeyMap[ch] !== undefined ? kurdishBarcodeKeyMap[ch] : ch);
    return s.replace(/\s+/g, '').toUpperCase();
}

// Route / to login.html by default
app.get('/', (req, res) => {
    res.redirect('/login.html');
});

// Protect /index.html & /preview_gomrg.html: if not logged in, redirect to login.html
app.get(['/index.html', '/preview_gomrg.html'], (req, res, next) => {
    if (!req.session || !req.session.user) {
        return res.redirect('/login.html');
    }
    next();
});

// Serve static files without default index.html taking over /; never cache HTML so updates apply immediately
app.use(express.static(path.join(__dirname, 'public'), {
    index: false,
    setHeaders: (res, filePath) => {
        if (/\.html?$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
        }
    }
}));

// ─── AUTH MIDDLEWARE ────────────────────────────────────────────────
function requireAuth(req, res, next) {
    if (req.session && req.session.user) return next();
    res.status(401).json({ success: false, message: 'ماوەی چوونەژوورەوەت بەسەرچووە، تکایە سەرلەنوێ بچۆ ژوورەوە' });
}

// ─── LOGIN API (HARDENED WITH BRUTE-FORCE PROTECTION & SESSION REGEN) ─
app.post('/api/login', async (req, res) => {
    try {
        const rawUser = req.body?.username;
        const rawPass = req.body?.password;
        if (typeof rawUser !== 'string' || typeof rawPass !== 'string' || !rawUser.trim() || !rawPass.trim()) {
            return res.status(400).json({ success: false, message: 'ناوی یوزەر و پاسۆرد داواکراوە' });
        }

        const cleanUser = rawUser.trim().slice(0, 100);
        const cleanPass = rawPass.trim().slice(0, 128);
        const lockKey = `${req.ip}:${cleanUser.toLowerCase()}`;
        const lockState = loginFailureTracker.isBlocked(lockKey);
        if (lockState.blocked) {
            auditLog('LOGIN_BLOCKED_RATE_LIMIT', { username: cleanUser, ip: req.ip });
            res.setHeader('Retry-After', String(lockState.retrySec));
            return res.status(429).json({
                success: false,
                message: `هەوڵی هەڵەی چوونەژوورەوە زۆر بووە، تکایە پاش ${Math.ceil(lockState.retrySec / 60)} خولەک هەوڵبدەرەوە`
            });
        }

        const pool = await getPool();
        const result = await pool.request()
            .input('uid', sql.NVarChar, cleanUser)
            .input('pwd', sql.NVarChar, cleanPass)
            .query(`SELECT id, User_id, User_Name, Permission, Place_ FROM Tbl_User WHERE User_id = @uid AND Password = @pwd AND AA = 'Yes'`);

        if (result.recordset.length === 0) {
            loginFailureTracker.recordFailure(lockKey);
            auditLog('LOGIN_FAILED', { username: cleanUser, ip: req.ip });
            return res.status(401).json({ success: false, message: 'ناوی یوزەر یان پاسۆردەکە هەڵەیە' });
        }

        loginFailureTracker.reset(lockKey);
        const user = result.recordset[0];
        const sessionUser = {
            id: user.id,
            username: user.User_id,
            name: user.User_id, // User_id is the person's name in Tbl_User; User_Name is phone number
            phone: user.User_Name || '',
            permission: user.Permission,
            place: user.Place_ || ''
        };
        sessionUser.isManager = isManagerUser(sessionUser);

        // Enforce working hours for non-MANAGER users (MANAGER always has access)
        if (!sessionUser.isManager) {
            try {
                const whStatus = await evaluateWorkHoursStatus();
                if (whStatus.isLocked) {
                    return res.status(423).json({
                        success: false,
                        workHoursLocked: true,
                        message: whStatus.message,
                        workHours: whStatus
                    });
                }
            } catch (_) { }
        }

        // Prevent Session Fixation by regenerating session ID upon authentication
        req.session.regenerate((regenErr) => {
            if (regenErr) {
                return sendSafeError(res, regenErr, 'کێشەی سێرڤەر لە کاتی دروستکردنی سێشن');
            }
            req.session.user = sessionUser;
            auditLog('LOGIN_SUCCESS', { username: sessionUser.username, place: sessionUser.place, ip: req.ip });
            res.json({ success: true, user: req.session.user });
        });
    } catch (err) {
        return sendSafeError(res, err, 'کێشەی سێرڤەر');
    }
});

// ─── GET ALL USERS (for login autocomplete - throttled) ─────────────
app.get('/api/users', usersListLimiter.middleware, async (req, res) => {
    try {
        const pool = await getPool();
        const result = await pool.request()
            .query(`SELECT User_id, Place_ FROM Tbl_User WHERE AA = 'Yes' ORDER BY User_id`);
        res.json(result.recordset);
    } catch (err) {
        return sendSafeError(res, err, 'کێشە لە هێنانی لیستی بەکارهێنەران');
    }
});

// ─── CHANGE PASSWORD (ALL AUTHENTICATED USERS) ──────────────────────
app.post('/api/change-password', requireAuth, async (req, res) => {
    try {
        const rawUser = req.body?.username;
        const rawOldPass = req.body?.oldPassword;
        const rawNewPass = req.body?.newPassword;

        if (
            typeof rawUser !== 'string' || !rawUser.trim() ||
            typeof rawOldPass !== 'string' || !rawOldPass.trim() ||
            typeof rawNewPass !== 'string' || !rawNewPass.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: 'تکایە ناوی یوزەر، پاسۆردی پێشوو و پاسۆردی نوێ بە تەواوی بنووسە'
            });
        }

        const cleanUser = rawUser.trim().slice(0, 100);
        const cleanOldPass = rawOldPass.trim().slice(0, 128);
        const cleanNewPass = rawNewPass.trim().slice(0, 128);

        if (cleanNewPass.length > 10) {
            return res.status(400).json({
                success: false,
                message: 'پاسۆردی نوێ نابێت لە ١٠ پیت یان ژمارە زیاتر بێت'
            });
        }

        if (cleanOldPass === cleanNewPass) {
            return res.status(400).json({
                success: false,
                message: 'پاسۆردی نوێ نابێت هەمان پاسۆردی پێشوو بێت'
            });
        }

        const pool = await getPool();
        const checkRes = await pool.request()
            .input('uid', sql.NVarChar, cleanUser)
            .input('oldPwd', sql.NVarChar, cleanOldPass)
            .query(`SELECT id, User_id FROM Tbl_User WHERE LTRIM(RTRIM(User_id)) = @uid AND LTRIM(RTRIM(Password)) = @oldPwd AND LTRIM(RTRIM(AA)) = 'Yes'`);

        if (checkRes.recordset.length === 0) {
            auditLog('PASSWORD_CHANGE_FAILED', {
                targetUser: cleanUser,
                byUser: req.session?.user?.username || '',
                ip: req.ip
            });
            return res.status(401).json({
                success: false,
                message: 'ناوی یوزەر یان پاسۆردی پێشوو هەڵەیە!'
            });
        }

        const targetId = checkRes.recordset[0].id;
        const updateRes = await pool.request()
            .input('id', sql.Int, targetId)
            .input('uid', sql.NVarChar, cleanUser)
            .input('newPwd', sql.NVarChar(10), cleanNewPass)
            .query(`UPDATE Tbl_User SET Password = @newPwd WHERE id = @id AND LTRIM(RTRIM(User_id)) = @uid AND LTRIM(RTRIM(AA)) = 'Yes'`);

        if (!updateRes.rowsAffected || updateRes.rowsAffected[0] === 0) {
            return res.status(500).json({
                success: false,
                message: 'پاسۆردەکە ئەپدەیت نەکرا، تکایە دووبارە هەوڵبدەرەوە'
            });
        }

        auditLog('PASSWORD_CHANGED', {
            targetUser: cleanUser,
            byUser: req.session?.user?.username || '',
            ip: req.ip
        });

        res.json({ success: true, message: 'پاسۆرد بە سەرکەوتوویی گۆڕدرا' });
    } catch (err) {
        return sendSafeError(res, err, 'کێشە لە گۆڕینی پاسۆرد');
    }
});

// ─── GET ALL PLACES (from Tbl_User, Gomrg, RAP, T1) ─────────────────
app.get('/api/places', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const result = await pool.request().query(`
            SELECT DISTINCT LTRIM(RTRIM(Place_)) AS place FROM Tbl_User WHERE Place_ IS NOT NULL AND LEN(LTRIM(RTRIM(Place_))) > 0 AND Place_ != '*'
            UNION
            SELECT DISTINCT LTRIM(RTRIM(P)) AS place FROM RAP WHERE P IS NOT NULL AND LEN(LTRIM(RTRIM(P))) > 0 AND P != '*' AND P != '0'
            UNION
            SELECT DISTINCT LTRIM(RTRIM(Q)) AS place FROM RAP WHERE Q IS NOT NULL AND LEN(LTRIM(RTRIM(Q))) > 0 AND Q != '*' AND Q != '0'
            UNION
            SELECT DISTINCT LTRIM(RTRIM(p)) AS place FROM Hijz WHERE p IS NOT NULL AND LEN(LTRIM(RTRIM(p))) > 0 AND p != '*' AND p != '0'
            UNION
            SELECT DISTINCT LTRIM(RTRIM(place)) AS place FROM Gomrg WHERE place IS NOT NULL AND LEN(LTRIM(RTRIM(place))) > 0 AND place != '*'
            UNION
            SELECT DISTINCT LTRIM(RTRIM(D)) AS place FROM T1 WHERE D IS NOT NULL AND LEN(LTRIM(RTRIM(D))) > 0 AND D != '*'
            ORDER BY place
        `);
        const places = result.recordset.map(r => r.place).filter(Boolean);
        res.json(places);
    } catch (err) {
        return sendSafeError(res, err, 'کێشە لە هێنانی شوێنەکان');
    }
});

// ─── LOGOUT ─────────────────────────────────────────────────────────
app.post('/api/logout', (req, res) => {
    const uname = req.session?.user?.username;
    req.session.destroy(() => {
        res.clearCookie('tc.sid', { httpOnly: true, sameSite: 'strict' });
        if (uname) auditLog('LOGOUT', { username: uname, ip: req.ip });
        res.json({ success: true });
    });
});

// ─── SESSION CHECK ───────────────────────────────────────────────────
app.get('/api/me', (req, res) => {
    if (req.session && req.session.user) {
        res.json({
            loggedIn: true,
            user: { ...req.session.user, isManager: isManagerUser(req.session.user) }
        });
    } else {
        res.json({ loggedIn: false });
    }
});

// ─── SEARCH VEHICLES ─────────────────────────────────────────────────
app.get('/api/search', requireAuth, async (req, res) => {
    try {
        const { q, field, scope } = req.query;
        if (!q) return res.json([]);

        const pool = await getPool();
        const term = `%${q}%`;
        const currentUser = req.session?.user || req.user || {};
        const isAdmin = isManagerUser(currentUser);
        const userName = (currentUser.name || currentUser.username || '').trim();
        const isUserTodayOnly = !isAdmin && scope === 'user';
        let scopeFilter = '';
        if (isUserTodayOnly) {
            scopeFilter = ` AND CAST(DD as date) = CAST(GETDATE() as date)`;
            if (userName) {
                scopeFilter += ` AND (LTRIM(RTRIM(FF)) = @userName OR LTRIM(RTRIM(GG)) = @userName)`;
            }
        }

        // T1 columns: A=PlateNo, B=Province, C=Type(bash), D=Office, E=Barad,
        // G=Owner, I=CarModel, J=CarCategory, K=Fuel, L=Color, M=Gear,
        // N=Doors, O=Cylinders, P=Year, Q=Seats, R=Chassis, FF=User, GG=Checker

        let whereClause = '';
        let topN = 50;
        switch (field) {
            case 'chassis':
                whereClause = `R LIKE @term`;
                break;
            case 'plate':
                whereClause = `A LIKE @term`;
                break;
            case 'owner':
                whereClause = `G LIKE @term`;
                break;
            case 'color':
                whereClause = `L LIKE @term`;
                break;
            case 'model':
                whereClause = `I LIKE @term`;
                break;
            case 'type':
                whereClause = `C LIKE @term`;
                break;
            default:
                topN = 100;
                whereClause = `(A LIKE @term OR G LIKE @term OR R LIKE @term OR I LIKE @term OR L LIKE @term OR C LIKE @term OR T LIKE @term)`;
        }

        const query = `SELECT TOP ${topN} id,A,B,C,D,E,G,H,I,J,K,L,M,N,O,P,Q,R,S,T,FF,GG,DD FROM T1 WHERE ${whereClause}${scopeFilter} ORDER BY DD DESC`;

        const request = pool.request().input('term', sql.NVarChar, term);
        if (isUserTodayOnly && userName) {
            request.input('userName', sql.NVarChar, userName);
        }
        const result = await request.query(query);

        // Map columns to readable names
        const mapped = result.recordset.map(r => ({
            id: r.id,
            plateNo: r.A,
            province: r.B,
            type: r.C,        // تایبەت / بار
            office: r.D,
            barad: r.E,
            owner: r.G,
            action: r.H,      // بەناوکردن / تۆماری یەکەم جار
            model: r.I,
            category: r.J,    // صالون / استیشن / براد
            fuel: r.K,
            color: r.L,
            gear: r.M,
            doors: r.N,
            cylinders: r.O,
            year: r.P,
            seats: r.Q,
            chassis: r.R,
            mobile: r.T,
            enteredBy: r.FF,
            checker: r.GG,
            date: r.DD
        }));

        res.json(mapped);
    } catch (err) {
        console.error('Search error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── GET VEHICLE DETAIL ──────────────────────────────────────────────
app.get('/api/vehicle/:id', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const result = await pool.request()
            .input('id', sql.Int, req.params.id)
            .query(`SELECT * FROM T1 WHERE id = @id`);
        if (result.recordset.length === 0) return res.status(404).json({ error: 'نەدۆزرایەوە' });
        res.json(result.recordset[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── GET COLORS LIST ─────────────────────────────────────────────────
app.get('/api/colors', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const result = await pool.request().query(`SELECT Colors FROM Tbl_Color ORDER BY Colors`);
        res.json(result.recordset.map(r => r.Colors));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── GET TABLO / PLATES LIST (parz) ──────────────────────────────────
app.get('/api/tablo', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const result = await pool.request().query(`
            SELECT DISTINCT LTRIM(RTRIM(par)) as par 
            FROM parz 
            WHERE par IS NOT NULL AND LEN(LTRIM(RTRIM(par))) > 0 
            ORDER BY par
        `);
        res.json(result.recordset.map(r => r.par));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── GET PROVINCES LIST ──────────────────────────────────────────────
app.get('/api/provinces', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const result = await pool.request().query(`
            SELECT DISTINCT LTRIM(RTRIM(par)) as par 
            FROM parz 
            WHERE par IS NOT NULL AND LEN(LTRIM(RTRIM(par))) > 0 
            ORDER BY par
        `);
        res.json(result.recordset.map(r => r.par));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── GET BASH / DEPARTMENTS LIST ─────────────────────────────────────
app.get('/api/bash', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const result = await pool.request().query(`
            SELECT DISTINCT LTRIM(RTRIM(C)) as bash 
            FROM T1 
            WHERE C IS NOT NULL AND LEN(LTRIM(RTRIM(C))) > 0 
            ORDER BY bash
        `);
        const dbItems = result.recordset.map(r => r.bash);
        const defaults = ['تایبەت', 'بار', 'کرێ', 'بیناسازی', 'ماتۆڕ', 'میری', 'کشتوکاڵی', 'ناوخۆ', 'هاتووچۆ', 'جۆری تر', 'باص', 'پاص', 'انشائی', 'تراکتۆر'];
        const all = Array.from(new Set([...defaults, ...dbItems]));
        res.json(all);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── GET OPERATIONS LIST (Tbl_Operations) ───────────────────────────
app.get('/api/operations', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const result = await pool.request().query(`
            SELECT DISTINCT LTRIM(RTRIM(Operation)) AS Operation 
            FROM Tbl_Operations 
            WHERE Operation IS NOT NULL AND LEN(LTRIM(RTRIM(Operation))) > 0 
            ORDER BY Operation
        `);
        res.json(result.recordset.map(r => r.Operation));
    } catch (err) {
        return sendSafeError(res, err, 'کێشە لە هێنانی لیستی جۆری مامەڵەکان');
    }
});

// ─── GET BARADS LIST (From Barad Table) ─────────────────────────────
app.get('/api/barads', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const result = await pool.request().query(`
            SELECT DISTINCT LTRIM(RTRIM(Barad)) AS Barad 
            FROM Barad 
            WHERE Barad IS NOT NULL AND LTRIM(RTRIM(Barad)) != '*' AND LEN(LTRIM(RTRIM(Barad))) > 0 
            ORDER BY Barad
        `);
        let list = result.recordset.map(r => r.Barad.trim());
        if (!list || list.length === 0) {
            const rT1 = await pool.request().query(`
                SELECT DISTINCT TOP 50 E FROM T1 
                WHERE E IS NOT NULL AND LEN(E) > 3 AND E NOT IN ('-','.') 
                ORDER BY E
            `);
            list = rT1.recordset.map(r => r.E.trim());
        }
        res.json(list);
    } catch (err) {
        console.error('Barads error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── FULL STATS (Manager Only) ───────────────────────────────────────
app.get('/api/stats/full', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const cu = req.session.user || {};
        const isManager = isManagerUser(cu);
        if (!isManager) {
            return res.status(403).json({ error: 'دەسەڵات نیە' });
        }

        const [total, today, week, month, byType, byProvince, byUser, byMonth] = await Promise.all([
            pool.request().query(`SELECT COUNT(*) as cnt FROM T1`),
            pool.request().query(`SELECT COUNT(*) as cnt FROM T1 WHERE CAST(DD as date)=CAST(GETDATE() as date)`),
            pool.request().query(`SELECT COUNT(*) as cnt FROM T1 WHERE DD >= DATEADD(day,-7,GETDATE())`),
            pool.request().query(`SELECT COUNT(*) as cnt FROM T1 WHERE DD >= DATEADD(day,-30,GETDATE())`),
            pool.request().query(`SELECT C as type_, COUNT(*) as cnt FROM T1 WHERE C IS NOT NULL GROUP BY C ORDER BY cnt DESC`),
            pool.request().query(`SELECT B as province, COUNT(*) as cnt FROM T1 WHERE B IS NOT NULL AND B!='' GROUP BY B ORDER BY cnt DESC`),
            pool.request().query(`SELECT TOP 15 FF as username, COUNT(*) as cnt FROM T1 WHERE FF IS NOT NULL AND FF!='' GROUP BY FF ORDER BY cnt DESC`),
            pool.request().query(`SELECT TOP 12 FORMAT(DD,'yyyy-MM') as month, COUNT(*) as cnt FROM T1 WHERE DD IS NOT NULL GROUP BY FORMAT(DD,'yyyy-MM') ORDER BY month DESC`)
        ]);

        res.json({
            total: total.recordset[0].cnt,
            today: today.recordset[0].cnt,
            week: week.recordset[0].cnt,
            month: month.recordset[0].cnt,
            byType: byType.recordset,
            byProvince: byProvince.recordset,
            byUser: byUser.recordset,
            byMonth: byMonth.recordset.reverse()
        });
    } catch (err) {
        console.error('Full stats error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── DETAILED STATS: T1 by Writer/Barad/Place + Date Range ───────────
app.get('/api/stats/detailed', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const cu = req.session.user || {};
        const isManager = isManagerUser(cu);
        if (!isManager) return res.status(403).json({ error: 'دەسەڵات نیە' });

        const { from, to } = req.query;
        const dateFrom = from || new Date(new Date().getFullYear(), 0, 1).toISOString().slice(0, 10);
        const dateTo = to || new Date().toISOString().slice(0, 10);

        const req1 = pool.request()
            .input('df', sql.Date, dateFrom)
            .input('dt', sql.Date, dateTo);

        const [byWriter, byBarad, byPlace, byDate] = await Promise.all([
            // By Writer (GG = checker/writer)
            req1.query(`
                SELECT GG as writer, COUNT(*) as cnt,
                    MIN(CAST(DD as date)) as first_date, MAX(CAST(DD as date)) as last_date,
                    CAST(CAST(DD as date) as nvarchar(20)) as date_
                FROM T1
                WHERE GG IS NOT NULL AND GG != '' AND GG != '*'
                  AND CAST(DD as date) BETWEEN @df AND @dt
                GROUP BY GG, CAST(DD as date)
                ORDER BY CAST(DD as date) DESC, cnt DESC
            `),
            // By Barad (E column)
            pool.request()
                .input('df2', sql.Date, dateFrom).input('dt2', sql.Date, dateTo)
                .query(`
                SELECT E as barad, COUNT(*) as cnt,
                    CAST(CAST(DD as date) as nvarchar(20)) as date_
                FROM T1
                WHERE E IS NOT NULL AND LEN(LTRIM(RTRIM(E))) > 2 AND E NOT IN ('-','.')
                  AND CAST(DD as date) BETWEEN @df2 AND @dt2
                GROUP BY E, CAST(DD as date)
                ORDER BY CAST(DD as date) DESC, cnt DESC
            `),
            // By Place/FF (FF = place column)
            pool.request()
                .input('df3', sql.Date, dateFrom).input('dt3', sql.Date, dateTo)
                .query(`
                SELECT FF as place_, COUNT(*) as cnt,
                    CAST(CAST(DD as date) as nvarchar(20)) as date_
                FROM T1
                WHERE FF IS NOT NULL AND FF != '' AND FF != '*'
                  AND CAST(DD as date) BETWEEN @df3 AND @dt3
                GROUP BY FF, CAST(DD as date)
                ORDER BY CAST(DD as date) DESC, cnt DESC
            `),
            // Daily summary for the range
            pool.request()
                .input('df4', sql.Date, dateFrom).input('dt4', sql.Date, dateTo)
                .query(`
                SELECT CAST(DD as date) as date_, COUNT(*) as cnt
                FROM T1
                WHERE CAST(DD as date) BETWEEN @df4 AND @dt4
                GROUP BY CAST(DD as date)
                ORDER BY CAST(DD as date) DESC
            `)
        ]);

        res.json({
            dateFrom, dateTo,
            byWriter: byWriter.recordset,
            byBarad: byBarad.recordset,
            byPlace: byPlace.recordset,
            byDate: byDate.recordset
        });
    } catch (err) {
        console.error('Detailed stats error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── GOMRG STATS: By Place & User + Date Range ───────────────────────
app.get('/api/stats/gomrg', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const cu = req.session.user || {};
        const isManager = isManagerUser(cu);
        if (!isManager) return res.status(403).json({ error: 'دەسەڵات نیە' });

        const { from, to } = req.query;
        const dateFrom = from || new Date(new Date().getFullYear(), 0, 1).toISOString().slice(0, 10);
        const dateTo = to || new Date().toISOString().slice(0, 10);

        const [byPlace, byUser, byDate] = await Promise.all([
            // By Place + date
            pool.request()
                .input('df', sql.Date, dateFrom).input('dt', sql.Date, dateTo)
                .query(`
                SELECT place, COUNT(*) as cnt,
                    CAST(CAST(date_insert as date) as nvarchar(20)) as date_
                FROM Gomrg
                WHERE place IS NOT NULL AND place != ''
                  AND CAST(date_insert as date) BETWEEN @df AND @dt
                GROUP BY place, CAST(date_insert as date)
                ORDER BY CAST(date_insert as date) DESC, cnt DESC
            `),
            // By User + date
            pool.request()
                .input('df2', sql.Date, dateFrom).input('dt2', sql.Date, dateTo)
                .query(`
                SELECT user_ as username, COUNT(*) as cnt,
                    CAST(CAST(date_insert as date) as nvarchar(20)) as date_
                FROM Gomrg
                WHERE user_ IS NOT NULL AND user_ != ''
                  AND CAST(date_insert as date) BETWEEN @df2 AND @dt2
                GROUP BY user_, CAST(date_insert as date)
                ORDER BY CAST(date_insert as date) DESC, cnt DESC
            `),
            // Daily summary
            pool.request()
                .input('df3', sql.Date, dateFrom).input('dt3', sql.Date, dateTo)
                .query(`
                SELECT CAST(date_insert as date) as date_, COUNT(*) as cnt
                FROM Gomrg
                WHERE CAST(date_insert as date) BETWEEN @df3 AND @dt3
                GROUP BY CAST(date_insert as date)
                ORDER BY CAST(date_insert as date) DESC
            `)
        ]);

        res.json({
            dateFrom, dateTo,
            byPlace: byPlace.recordset,
            byUser: byUser.recordset,
            byDate: byDate.recordset
        });
    } catch (err) {
        console.error('Gomrg stats error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── STATS (TODAY'S OPERATIONS: REGISTRATION + GOMRG + RAPORT + HIJZ) ──────
app.get('/api/stats', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const currentUser = req.session.user || {};
        const isManager = isManagerUser(currentUser);

        // Optional query param: ?scope=all or ?scope=user (defaults to user)
        const requestedScope = req.query.scope; // 'all' or 'user'
        const shouldFilterByUser = (!requestedScope) || requestedScope === 'user' || (!isManager);

        const userName = (currentUser.name || currentUser.username || '').trim();
        const userPlace = (currentUser.place || '').trim();

        let t1Query, gomrgQuery, rapQuery, hijzQuery, totalQuery;

        if (shouldFilterByUser) {
            // Filter by the logged-in employee's operations today
            t1Query = `SELECT COUNT(*) as cnt FROM T1 WHERE CAST(DD as date) = CAST(GETDATE() as date) AND (GG = @userName OR FF = @userName)`;
            gomrgQuery = `SELECT COUNT(*) as cnt FROM Gomrg WHERE CAST(date_insert as date) = CAST(GETDATE() as date) AND (user_ = @userName)`;
            rapQuery = `SELECT COUNT(*) as cnt FROM RAP WHERE CAST(O as date) = CAST(GETDATE() as date) AND (R = @userName)`;
            hijzQuery = `SELECT COUNT(*) as cnt FROM Hijz WHERE CAST(Date_Releasing as date) = CAST(GETDATE() as date) AND (UUser = @userName)`;
            totalQuery = `SELECT COUNT(*) as cnt FROM T1 WHERE (GG = @userName OR FF = @userName)`;
        } else {
            // Full manager view (all employees' operations today)
            t1Query = `SELECT COUNT(*) as cnt FROM T1 WHERE CAST(DD as date) = CAST(GETDATE() as date)`;
            gomrgQuery = `SELECT COUNT(*) as cnt FROM Gomrg WHERE CAST(date_insert as date) = CAST(GETDATE() as date)`;
            rapQuery = `SELECT COUNT(*) as cnt FROM RAP WHERE CAST(O as date) = CAST(GETDATE() as date)`;
            hijzQuery = `SELECT COUNT(*) as cnt FROM Hijz WHERE CAST(Date_Releasing as date) = CAST(GETDATE() as date)`;
            totalQuery = `SELECT COUNT(*) as cnt FROM T1`;
        }

        // Each query MUST use its own pool.request() to avoid "Can only execute one request at a time" error
        const makeReq = () => {
            const r = pool.request();
            r.input('userName', sql.NVarChar, userName);
            r.input('userPlace', sql.NVarChar, userPlace);
            return r;
        };

        const [t1Res, gomrgRes, rapRes, hijzRes, totalRes] = await Promise.all([
            makeReq().query(t1Query),
            makeReq().query(gomrgQuery),
            makeReq().query(rapQuery),
            makeReq().query(hijzQuery),
            makeReq().query(totalQuery)
        ]);

        const t1Today = t1Res.recordset[0]?.cnt || 0;
        const gomrgToday = gomrgRes.recordset[0]?.cnt || 0;
        const raportToday = rapRes.recordset[0]?.cnt || 0;
        const hijzToday = hijzRes.recordset[0]?.cnt || 0;
        const todayTotal = t1Today + gomrgToday + raportToday + hijzToday;

        res.json({
            success: true,
            t1Today,
            gomrgToday,
            raportToday,
            hijzToday,
            todayTotal,
            total: totalRes.recordset[0]?.cnt || 0,
            today: t1Today,
            isManager: Boolean(isManager),
            scope: shouldFilterByUser ? 'user' : 'all',
            scopedName: shouldFilterByUser ? userName : 'سەرجەم بەشەکان (گشتی)',
            currentUser: {
                username: currentUser.username,
                name: currentUser.name,
                place: currentUser.place,
                permission: currentUser.permission
            }
        });
    } catch (err) {
        console.error('Stats error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── DASHBOARD TODAY RECORDS (DATA GRID VIEW) ───────────────────────────
app.get('/api/dashboard/today-records', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const currentUser = req.session.user || {};
        const isManager = isManagerUser(currentUser);

        const category = String(req.query.category || 'registration').toLowerCase();
        const requestedScope = req.query.scope; // 'all' or 'user'
        const shouldFilterByUser = (!requestedScope) || requestedScope === 'user' || (!isManager);

        const userName = (currentUser.name || currentUser.username || '').trim();
        const userId = (currentUser.username || '').trim();
        const searchTerm = (req.query.q || '').trim();

        const request = pool.request();
        request.input('userName', sql.NVarChar, userName);
        request.input('userId', sql.NVarChar, userId);
        if (searchTerm) {
            request.input('searchTerm', sql.NVarChar, `%${escapeLike(searchTerm)}%`);
        }

        let query = '';

        if (category === 'registration' || category === 't1') {
            let filter = 'CAST(DD as date) = CAST(GETDATE() as date)';
            if (shouldFilterByUser) {
                filter += ' AND (GG = @userName OR FF = @userName OR FF = @userId OR GG = @userId)';
            }
            if (searchTerm) {
                filter += ' AND (A LIKE @searchTerm OR R LIKE @searchTerm OR G LIKE @searchTerm OR E LIKE @searchTerm OR P LIKE @searchTerm OR HH LIKE @searchTerm OR KK LIKE @searchTerm)';
            }
            query = `
                SELECT TOP 300
                    id,
                    A as plateNo,
                    B as province,
                    C as plateType,
                    D as place,
                    E as carType,
                    P as model,
                    L as color,
                    R as chassis,
                    G as owner,
                    H as transactionType,
                    DD as date_,
                    FF as registrar,
                    GG as checker,
                    COALESCE(NULLIF(LTRIM(RTRIM(HH)), ''), KK) as barcode
                FROM T1
                WHERE ${filter}
                ORDER BY id DESC
            `;
        } else if (category === 'gomrg') {
            let filter = 'CAST(date_insert as date) = CAST(GETDATE() as date)';
            if (shouldFilterByUser) {
                filter += ' AND (user_ = @userName OR user_ = @userId)';
            }
            if (searchTerm) {
                filter += ' AND (car_n LIKE @searchTerm OR shassy LIKE @searchTerm OR Full_name LIKE @searchTerm OR car_type LIKE @searchTerm OR CAST(IDD AS NVARCHAR) LIKE @searchTerm)';
            }
            query = `
                SELECT TOP 300
                    id,
                    IDD,
                    car_n as plateNo,
                    parezga as province,
                    bash as plateType,
                    shassy as chassis,
                    car_type as carType,
                    model,
                    Full_name as owner,
                    resoon as reason,
                    place,
                    date_insert as date_,
                    user_ as registrar
                FROM Gomrg
                WHERE ${filter}
                ORDER BY id DESC
            `;
        } else if (category === 'raport') {
            let filter = 'CAST(O as date) = CAST(GETDATE() as date)';
            if (shouldFilterByUser) {
                filter += ' AND (R = @userName OR R = @userId)';
            }
            if (searchTerm) {
                filter += ' AND (A LIKE @searchTerm OR G LIKE @searchTerm OR D LIKE @searchTerm OR M LIKE @searchTerm OR N LIKE @searchTerm)';
            }
            query = `
                SELECT TOP 300
                    id,
                    A as plateNo,
                    B as province,
                    C as plateType,
                    D as carType,
                    E as model,
                    F as color,
                    G as chassis,
                    H as qamara,
                    I as arabana1_chassis,
                    J as arabana1_color,
                    K as arabana2_chassis,
                    L as arabana2_color,
                    M as owner,
                    N as problem,
                    N as note,
                    O as date_,
                    P as directorate,
                    Q as place,
                    R as registrar,
                    S as outSeq
                FROM RAP
                WHERE ${filter}
                ORDER BY id DESC
            `;
        } else if (category === 'hijz') {
            if (!isManager) {
                auditLog('RBAC_DENIED_HIJZ_TODAY', { user: currentUser.username, ip: req.ip });
                return res.status(403).json({ success: false, message: 'دەسەڵاتی بەڕێوەبەر پێویستە' });
            }
            let filter = 'CAST(Date_Releasing as date) = CAST(GETDATE() as date)';
            if (shouldFilterByUser) {
                filter += ' AND (UUser = @userName OR UUser = @userId)';
            }
            if (searchTerm) {
                filter += ' AND (Auto_No LIKE @searchTerm OR Reg_Name LIKE @searchTerm OR car_Note LIKE @searchTerm OR Place_ LIKE @searchTerm)';
            }
            query = `
                SELECT TOP 300
                    idd as id,
                    Auto_No as plateNo,
                    Place_ as province,
                    Car_Plet as plateType,
                    Date_Releasing as date_,
                    Reg_Name as owner,
                    car_Note as note,
                    UUser as registrar
                FROM Hijz
                WHERE ${filter}
                ORDER BY idd DESC
            `;
        } else {
            return res.status(400).json({ error: 'جۆری نادیار' });
        }

        const result = await request.query(query);
        res.json({
            success: true,
            category,
            scope: shouldFilterByUser ? 'user' : 'all',
            scopedName: shouldFilterByUser ? userName : 'گشتی (سەرجەم بەکارهێنەران)',
            count: result.recordset.length,
            records: result.recordset
        });
    } catch (err) {
        console.error('Dashboard today records error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── GET SUSPICIOUS VEHICLES (RAP) ──────────────────────────────────
app.get('/api/suspicious', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const result = await pool.request()
            .query(`SELECT TOP 200 id,A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,P,Q,R,S FROM RAP ORDER BY O DESC`);

        const mapped = result.recordset.map(r => ({
            id: r.id,
            plateNo: r.A,
            province: r.B,
            type: r.C,
            model: r.D,
            year: r.E,
            color: r.F,
            chassis: r.G,
            qamara: r.H,
            arabana1_chassis: r.I,
            arabana1_color: r.J,
            arabana2_chassis: r.K,
            arabana2_color: r.L,
            owner: r.M,
            note: r.N,
            date: r.O,
            directorate: r.P,
            place: r.Q,
            checker: r.R,
            outSeq: r.S
        }));
        res.json(mapped);
    } catch (err) {
        console.error('Suspicious error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── RAPORT (RAP TABLE) ─────────────────────────────────────────────
app.get('/api/raport/init', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const cu = req.session.user || {};

        const [rSeq, rPlaces, rTablos, rBashes, rBarads, rReasons, rDirectorates] = await Promise.all([
            pool.request().query(`SELECT ISNULL(MAX(S), 0) + 1 AS nextS FROM RAP`),
            pool.request().query(`
                SELECT DISTINCT Q AS place FROM RAP 
                WHERE Q IS NOT NULL AND LEN(TRIM(Q)) > 0 AND Q != '*' AND Q != '0'
                UNION
                SELECT DISTINCT Place_ AS place FROM Tbl_User 
                WHERE Place_ IS NOT NULL AND LEN(TRIM(Place_)) > 0 AND Place_ != '*'
                ORDER BY place
            `),
            pool.request().query(`SELECT DISTINCT Tablo_Name FROM Tbl_Tablo ORDER BY Tablo_Name`),
            pool.request().query(`
                SELECT DISTINCT C AS bash FROM RAP 
                WHERE C IS NOT NULL AND LEN(TRIM(C)) > 0 AND C != '0'
                ORDER BY bash
            `),
            pool.request().query(`
                SELECT DISTINCT Barad FROM Barad 
                WHERE Barad IS NOT NULL AND Barad != '*' AND LEN(TRIM(Barad)) > 0
                ORDER BY Barad
            `),
            pool.request().query(`
                SELECT TOP 20 N as reason, COUNT(*) as cnt FROM RAP 
                WHERE N IS NOT NULL AND LEN(TRIM(N)) > 3 
                GROUP BY N ORDER BY cnt DESC
            `),
            pool.request().query(`
                SELECT DISTINCT P AS directorate FROM RAP 
                WHERE P IS NOT NULL AND LEN(TRIM(P)) > 0 AND P != '*' AND P != '0'
                ORDER BY directorate
            `)
        ]);

        const nextS = rSeq.recordset[0]?.nextS || 3407;
        const places = rPlaces.recordset.map(x => x.place).filter(Boolean);
        const tablos = rTablos.recordset.map(x => x.Tablo_Name).filter(Boolean);
        const bashes = rBashes.recordset.map(x => x.bash).filter(Boolean);
        const barads = rBarads.recordset.map(x => x.Barad).filter(Boolean);
        const reasons = rReasons.recordset.map(x => x.reason.trim()).filter(Boolean);
        let directorates = rDirectorates.recordset.map(x => x.directorate).filter(Boolean);
        if (!directorates.includes('سلێمانی')) directorates.unshift('سلێمانی');
        if (!directorates.includes('هەڵەبجە')) directorates.push('هەڵەبجە');

        res.json({
            success: true,
            nextS,
            places,
            tablos,
            bashes,
            barads,
            reasons,
            directorates,
            currentUser: {
                username: cu.username || '',
                name: cu.name || cu.username || '',
                place: cu.place || '*'
            }
        });
    } catch (err) {
        console.error('Raport init error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/raport/search-car', requireAuth, async (req, res) => {
    try {
        const rawPlate = (req.query.plate || req.query.car_n || req.query.carNo || req.query.auto_no || '').trim();
        if (!rawPlate) {
            return res.status(400).json({ success: false, message: 'تکایە ژمارەی ئۆتۆمبێل بنووسە' });
        }

        const pool = await getPool();
        const cleanPlate = rawPlate
            .replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
            .replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
        const cleanPlateNoSpace = cleanPlate.replace(/\s+/g, '');
        const cleanTablo = (req.query.tablo || req.query.plet || req.query.parezga || '').trim();
        const cleanBash = (req.query.bash || '').trim();

        // 1. Search in [Taqega].[dbo].[VA] FIRST (as requested by user)
        try {
            let reqVA = pool.request()
                .input('plate', sql.NVarChar, cleanPlate)
                .input('plateNoSpace', sql.NVarChar, cleanPlateNoSpace)
                .input('tablo', sql.NVarChar, cleanTablo)
                .input('tabloLike', sql.NVarChar, `%${cleanTablo}%`)
                .input('tabloLikeClean', sql.NVarChar, `%${cleanTablo.replace(/ى/g, 'ی')}%`)
                .input('bash', sql.NVarChar, cleanBash)
                .input('bashLike', sql.NVarChar, `%${cleanBash}%`);

            let qVA = `
                SELECT TOP 1 * FROM [Taqega].[dbo].[VA]
                WHERE (
                    REPLACE(auto_no, ' ', '') = @plateNoSpace
                    OR auto_no = @plate
                    OR REPLACE(auto_no, ' ', '') = @plate
                    OR shassy = @plate
                    OR REPLACE(shassy, ' ', '') = @plateNoSpace
                )
            `;
            if (cleanTablo && cleanTablo !== '*' && cleanTablo !== 'هەموو') {
                qVA += ` AND (
                    plet = @tablo
                    OR REPLACE(REPLACE(plet, N'ى', N'ی'), N'ك', N'ک') = REPLACE(REPLACE(@tablo, N'ى', N'ی'), N'ك', N'ک')
                    OR plet LIKE @tabloLike
                    OR REPLACE(plet, N'ى', N'ی') LIKE @tabloLikeClean
                ) `;
            }
            if (cleanBash && cleanBash !== '*' && cleanBash !== 'هەموو') {
                qVA += ` AND (
                    bash = @bash
                    OR REPLACE(REPLACE(bash, N'ى', N'ی'), N'ك', N'ک') = REPLACE(REPLACE(@bash, N'ى', N'ی'), N'ك', N'ک')
                    OR bash LIKE @bashLike
                ) `;
            }
            qVA += ` AND LTRIM(RTRIM(resulat)) = N'دەرچووە' ORDER BY id DESC `;

            let rVA = await reqVA.query(qVA);
            if (rVA.recordset && rVA.recordset.length > 0) {
                const row = rVA.recordset[0];
                return res.json({
                    success: true,
                    source: 'VA',
                    data: {
                        car_no: row.auto_no || cleanPlate,
                        tablo: (row.plet || cleanTablo || '').replace(/ى/g, 'ی'),
                        bash: row.bash || cleanBash,
                        model: row.car_type || '',
                        year: row.Model || row.model || '0',
                        color: row.color || '',
                        chassis: (row.shassy && row.shassy.trim() !== '') ? row.shassy.trim() : '*',
                        qamara: '*',
                        owner: '',
                        arabana1_chassis: '*',
                        arabana1_color: '',
                        arabana2_chassis: '*',
                        arabana2_color: '',
                        barad1: row.AA || '',
                        place: (row.CC || '').replace(/^تاقیگەی\s*/, '').replace(/^تاقیگەى\s*/, '').trim() || ''
                    }
                });
            }
        } catch (e) {
            console.warn('VA lookup warning:', e.message);
        }

        // 2. Fallback to T1
        let reqT1 = pool.request()
            .input('plate', sql.NVarChar, cleanPlate)
            .input('tablo', sql.NVarChar, cleanTablo)
            .input('tabloLike', sql.NVarChar, `%${cleanTablo}%`)
            .input('bash', sql.NVarChar, cleanBash)
            .input('bashLike', sql.NVarChar, `%${cleanBash}%`);

        let qT1 = `
            SELECT TOP 1 * FROM T1
            WHERE (
                REPLACE(A, ' ', '') = REPLACE(@plate, ' ', '')
                OR A = @plate
                OR R = @plate
            )
        `;
        if (cleanTablo && cleanTablo !== '*') {
            qT1 += ` AND (B = @tablo OR B LIKE @tabloLike) `;
        }
        if (cleanBash && cleanBash !== '*') {
            qT1 += ` AND (C = @bash OR C LIKE @bashLike) `;
        }
        qT1 += ` ORDER BY DD DESC, id DESC `;

        let rT1 = await reqT1.query(qT1);

        if (rT1.recordset && rT1.recordset.length > 0) {
            const row = rT1.recordset[0];
            return res.json({
                success: true,
                source: 'T1',
                data: {
                    car_no: row.A || cleanPlate,
                    tablo: row.B || cleanTablo,
                    bash: row.C || cleanBash,
                    model: row.I || '',
                    year: row.P || '0',
                    color: row.L || '',
                    chassis: row.R || '',
                    qamara: row.S || '*',
                    owner: row.E || '',
                    arabana1_chassis: row.W || '',
                    arabana1_color: row.X || '',
                    arabana2_chassis: row.AA || '',
                    arabana2_color: row.BB || '',
                    barad1: row.GG || '',
                    place: row.FF || ''
                }
            });
        }

        // 2. Fallback to TBL_B
        try {
            let rB = await pool.request()
                .input('plate', sql.NVarChar, cleanPlate)
                .query(`SELECT TOP 1 * FROM TBL_B WHERE Auto_No = @plate OR Shassy = @plate ORDER BY idd DESC`);
            if (rB.recordset && rB.recordset.length > 0) {
                const row = rB.recordset[0];
                return res.json({
                    success: true,
                    source: 'TBL_B',
                    data: {
                        car_no: row.Auto_No || cleanPlate,
                        tablo: row.Car_Plet || cleanTablo,
                        bash: row.Car_Bash || cleanBash,
                        model: row.Auto_Type || '',
                        year: row.Model || '0',
                        color: row.Color || '',
                        chassis: row.Shassy || '',
                        qamara: row.qamara || '*',
                        owner: row.Reg_Name || '',
                        arabana1_chassis: row.A_Shassy || '',
                        arabana1_color: row.A_color || '',
                        arabana2_chassis: row.B_Shassy || '',
                        arabana2_color: row.B_color || '',
                        barad1: row.Barad || '',
                        place: row.Place_ || row.Place || ''
                    }
                });
            }
        } catch (e) {
            console.warn('TBL_B lookup skipped:', e.message);
        }

        return res.json({
            success: false,
            message: 'هیچ ئۆتۆمبێلێک بەم زانیارییانەوە نەدۆزرایەوە، دەتوانیت زانیارییەکان بە دەست بنووسیت.'
        });
    } catch (err) {
        console.error('Raport search error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── CHECK IF RAPORT IS REGISTERED IN DATABASE BEFORE PRINTING ─────
app.get('/api/raport/check-registered', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const plate = String(req.query.plate || '').trim();
        const tablo = String(req.query.tablo || '').trim();
        const bash = String(req.query.bash || '').trim();
        const reason = String(req.query.reason || '').trim();
        const id = parseInt(req.query.id, 10);

        if (!plate && !id) {
            return res.status(400).json({ success: false, registered: false, message: 'ژمارەی ئۆتۆمبێل پێویستە' });
        }

        let r = null;
        if (id && !isNaN(id) && id > 0) {
            r = await pool.request()
                .input('id', sql.Int, id)
                .query(`SELECT TOP 1 * FROM RAP WHERE id = @id`);
        }

        if (!r || !r.recordset || r.recordset.length === 0) {
            const cleanPlate = plate
                .replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
                .replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
            const cleanPlateNoSpace = cleanPlate.replace(/\s+/g, '');

            let q = pool.request()
                .input('plate', sql.NVarChar, cleanPlate)
                .input('plateNoSpace', sql.NVarChar, cleanPlateNoSpace);

            let queryStr = `
                SELECT TOP 1 * FROM RAP 
                WHERE (A = @plate OR REPLACE(A, ' ', '') = @plateNoSpace)
            `;
            if (tablo && tablo !== '*' && tablo !== 'هەموو') {
                q.input('tablo', sql.NVarChar, tablo);
                queryStr += ` AND (B = @tablo OR REPLACE(REPLACE(B, N'ى', N'ی'), N'ك', N'ک') = REPLACE(REPLACE(@tablo, N'ى', N'ی'), N'ك', N'ک')) `;
            }
            if (bash && bash !== '*' && bash !== 'هەموو') {
                q.input('bash', sql.NVarChar, bash);
                queryStr += ` AND (C = @bash OR REPLACE(REPLACE(C, N'ى', N'ی'), N'ك', N'ک') = REPLACE(REPLACE(@bash, N'ى', N'ی'), N'ك', N'ک')) `;
            }
            queryStr += ` ORDER BY id DESC`;
            r = await q.query(queryStr);
        }

        if (r && r.recordset && r.recordset.length > 0) {
            const row = r.recordset[0];
            return res.json({
                success: true,
                registered: true,
                data: row
            });
        }

        return res.json({
            success: true,
            registered: false,
            message: 'ئەم ئۆتۆمبێلە لە داتابەیسدا تۆمار نەکراوە'
        });
    } catch (err) {
        console.error('Check registered raport error:', err);
        return res.status(500).json({ success: false, registered: false, error: err.message });
    }
});

// ─── DUAL-SERVER HIJZ INSERTION & OFFLINE QUEUE (ATOMIC STORAGE) ────
const PENDING_HIJZ_FILE = path.join(getSecurityDataDir('data'), 'pending_hijz_90.json');
const LEGACY_PENDING_HIJZ_FILE = path.join(__dirname, 'pending_hijz_90.json');

function getPendingHijz90() {
    try {
        if (fs.existsSync(PENDING_HIJZ_FILE)) {
            return JSON.parse(fs.readFileSync(PENDING_HIJZ_FILE, 'utf8') || '[]');
        }
        if (fs.existsSync(LEGACY_PENDING_HIJZ_FILE)) {
            return JSON.parse(fs.readFileSync(LEGACY_PENDING_HIJZ_FILE, 'utf8') || '[]');
        }
        return [];
    } catch (e) {
        return [];
    }
}

function savePendingHijz90(list) {
    try {
        atomicWriteFileSync(PENDING_HIJZ_FILE, JSON.stringify(list, null, 2), 'utf8');
    } catch (e) {
        console.error('Failed to save pending Hijz list:', e);
    }
}

function queueHijzFor90(data) {
    const list = getPendingHijz90();
    const cleanAuto = String(data.Auto_No || '').trim().toUpperCase();
    const cleanVin = String(data.Reg_Name || '').trim().toUpperCase();
    const exists = list.some(item =>
        String(item.Auto_No || '').trim().toUpperCase() === cleanAuto &&
        String(item.Reg_Name || '').trim().toUpperCase() === cleanVin
    );
    if (!exists) {
        list.push({
            ...data,
            queuedAt: new Date().toISOString()
        });
        savePendingHijz90(list);
        console.log(`[HIJZ QUEUE] 📥 Queued car ${data.Auto_No} for server 90 sync (Total pending: ${list.length})`);
    }
}

async function syncPendingHijzTo90() {
    const list = getPendingHijz90();
    if (!list.length) return { synced: 0, remaining: 0 };

    console.log(`[HIJZ SYNC] 🔄 Attempting to sync ${list.length} pending records to 62.201.232.90...`);
    let p90;
    try {
        p90 = await getPool90();
        // quick probe
        await p90.request().query('SELECT 1 AS probe');
    } catch (e) {
        console.log(`[HIJZ SYNC] ⚠️ 62.201.232.90 is still unreachable (${e.message}). Will retry automatically.`);
        return { synced: 0, remaining: list.length, error: e.message };
    }

    const remaining = [];
    let synced = 0;

    const query = `
        INSERT INTO Hijz (Auto_No, Place_, Car_Plet, Date_Releasing, Reg_Name, car_Note, UUser, p, B, C)
        VALUES (@Auto_No, @Place_, @Car_Plet, @Date_Releasing, @Reg_Name, @car_Note, @UUser, @p, @B, @C)
    `;

    for (const item of list) {
        try {
            const req = p90.request();
            req.input('Auto_No', sql.NVarChar, String(item.Auto_No || '').trim().slice(0, 7));
            req.input('Place_', sql.NVarChar, String(item.Place_ || 'سلێمانی').trim().slice(0, 20));
            req.input('Car_Plet', sql.NVarChar, String(item.Car_Plet || 'تایبەت').trim().slice(0, 20));
            req.input('Date_Releasing', sql.NVarChar, String(item.Date_Releasing || new Date().toISOString().slice(0, 10)).trim().slice(0, 10));
            req.input('Reg_Name', sql.NVarChar, String(item.Reg_Name || '').trim().toUpperCase().slice(0, 50));
            req.input('car_Note', sql.NVarChar, String(item.car_Note || '').trim().slice(0, 200));
            req.input('UUser', sql.NVarChar, String(item.UUser || 'سیستەم').slice(0, 75));
            req.input('p', sql.NVarChar, String(item.p || 'بێستون').slice(0, 50));
            req.input('B', sql.NVarChar, String(item.B || '').trim().slice(0, 50));
            req.input('C', sql.NVarChar, String(item.C || '').trim().slice(0, 40));

            await req.query(query);
            synced++;
            console.log(`[HIJZ SYNC] ✅ Successfully synced car ${item.Auto_No} to 62.201.232.90`);
        } catch (err) {
            console.error(`[HIJZ SYNC] ❌ Error syncing car ${item.Auto_No}:`, err.message);
            remaining.push(item);
        }
    }

    savePendingHijz90(remaining);
    return { synced, remaining: remaining.length };
}

// Background auto-sync worker every 60 seconds
setInterval(() => {
    const list = getPendingHijz90();
    if (list.length > 0) {
        syncPendingHijzTo90().catch(() => { });
    }
}, 60000);

async function insertHijzToBothServers(data) {
    const query = `
        INSERT INTO Hijz (Auto_No, Place_, Car_Plet, Date_Releasing, Reg_Name, car_Note, UUser, p, B, C)
        VALUES (@Auto_No, @Place_, @Car_Plet, @Date_Releasing, @Reg_Name, @car_Note, @UUser, @p, @B, @C)
    `;

    const bind = (req) => {
        req.input('Auto_No', sql.NVarChar, String(data.Auto_No || '').trim().slice(0, 7));
        req.input('Place_', sql.NVarChar, String(data.Place_ || 'سلێمانی').trim().slice(0, 20));
        req.input('Car_Plet', sql.NVarChar, String(data.Car_Plet || 'تایبەت').trim().slice(0, 20));
        req.input('Date_Releasing', sql.NVarChar, String(data.Date_Releasing || new Date().toISOString().slice(0, 10)).trim().slice(0, 10));
        req.input('Reg_Name', sql.NVarChar, String(data.Reg_Name || '').trim().toUpperCase().slice(0, 50));
        req.input('car_Note', sql.NVarChar, String(data.car_Note || '').trim().slice(0, 200));
        req.input('UUser', sql.NVarChar, String(data.UUser || 'سیستەم').slice(0, 75));
        req.input('p', sql.NVarChar, String(data.p || 'بێستون').slice(0, 50));
        req.input('B', sql.NVarChar, String(data.B || '').trim().slice(0, 50));
        req.input('C', sql.NVarChar, String(data.C || '').trim().slice(0, 40));
        return req;
    };

    const task190 = (async () => {
        try {
            const p190 = await getPool();
            await bind(p190.request()).query(query);
            console.log(`[HIJZ DUAL-INSERT] ✅ Saved on 62.201.232.190 for car ${data.Auto_No}`);
            return { server: '62.201.232.190', success: true };
        } catch (err) {
            console.error(`[HIJZ DUAL-INSERT] ❌ Failed on 62.201.232.190:`, err.message);
            return { server: '62.201.232.190', success: false, error: err.message };
        }
    })();

    const task90 = (async () => {
        try {
            const p90 = await getPool90();
            await bind(p90.request()).query(query);
            console.log(`[HIJZ DUAL-INSERT] ✅ Saved on 62.201.232.90 for car ${data.Auto_No}`);
            // If connection worked, check if there are any previously pending records to sync
            setImmediate(() => syncPendingHijzTo90().catch(() => { }));
            return { server: '62.201.232.90', success: true };
        } catch (err) {
            console.error(`[HIJZ DUAL-INSERT] ⚠️ Failed on 62.201.232.90 (${err.message}). Adding to offline queue.`);
            queueHijzFor90(data);
            return { server: '62.201.232.90', success: false, queued: true, error: err.message };
        }
    })();

    const [r190, r90] = await Promise.all([task190, task90]);
    return { r190, r90 };
}

app.post('/api/raport', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const b = req.body || {};

        if (!b.A || !String(b.A).trim()) {
            return res.status(400).json({ success: false, message: 'تکایە ژمارەی ئۆتۆمبێل پڕبکەرەوە (پێویستە)' });
        }
        if (!b.B || !String(b.B).trim() || b.B === '*' || b.B === 'هەموو') {
            return res.status(400).json({ success: false, message: 'تکایە پارێزگا / تابلۆ دیاری بکە (پێویستە)' });
        }
        if (!b.C || !String(b.C).trim() || b.C === '*' || b.C === 'هەموو') {
            return res.status(400).json({ success: false, message: 'تکایە بەش دیاری بکە (پێویستە)' });
        }
        if (!b.N || !String(b.N).trim()) {
            return res.status(400).json({ success: false, message: 'تکایە هۆکاری ناردن (دەینێرین بۆتان بەمەبەستی) بنووسە (پێویستە)' });
        }

        // Auto-generate S if not passed or <= 0
        let sVal = parseInt(b.S, 10);
        if (isNaN(sVal) || sVal <= 0) {
            const rSeq = await pool.request().query(`SELECT ISNULL(MAX(S), 0) + 1 AS nextS FROM RAP`);
            sVal = rSeq.recordset[0]?.nextS || 3407;
        }

        const dateVal = b.O ? new Date(b.O) : new Date();
        const dateStr = b.O ? String(b.O).slice(0, 10) : new Date().toISOString().slice(0, 10);
        const userName = String(req.session?.user?.name || req.session?.user?.username || b.UUser || 'سیستەم').trim();
        const placeVal = String(b.place || b.P || req.session?.user?.place || 'بێستون').trim();
        const tabloVal = String(b.B || '').trim();
        const bashVal = String(b.C || '').trim();
        const barad1 = String(b.barad1 || b.Q || '').trim();
        const barad2 = String(b.barad2 || b.R || '').trim();
        const directorateVal = 'بەڕێوەبەرایەتی هاتووچۆی پارێزگای سلێمانی';

        // 1. INSERT INTO RAP table
        const insertRapReq = pool.request()
            .input('A', sql.NVarChar, String(b.A || '').trim())
            .input('B', sql.NVarChar, tabloVal)
            .input('C', sql.NVarChar, bashVal)
            .input('D', sql.NVarChar, String(b.D || '').trim())
            .input('E', sql.NVarChar, String(b.E || '0').trim())
            .input('F', sql.NVarChar, String(b.F || '').trim())
            .input('G', sql.NVarChar, String(b.G || '').trim())
            .input('H', sql.NVarChar, String(b.H || '*').trim())
            .input('I', sql.NVarChar, String(b.I || '*').trim())
            .input('J', sql.NVarChar, String(b.J || '').trim())
            .input('K', sql.NVarChar, String(b.K || '*').trim())
            .input('L', sql.NVarChar, String(b.L || '').trim())
            .input('M', sql.NVarChar, String(b.M || '').trim())
            .input('N', sql.NVarChar, String(b.N || '').trim())
            .input('O', sql.Date, dateVal)
            .input('P', sql.NVarChar, placeVal)
            .input('Q', sql.NVarChar, barad1 || placeVal)
            .input('R', sql.NVarChar, barad2 || userName)
            .input('S', sql.Int, sVal);

        const qRap = `
            INSERT INTO RAP (A, B, C, D, E, F, G, H, I, J, K, L, M, N, O, P, Q, R, S)
            VALUES (@A, @B, @C, @D, @E, @F, @G, @H, @I, @J, @K, @L, @M, @N, @O, @P, @Q, @R, @S);
            SELECT SCOPE_IDENTITY() AS insertedId;
        `;
        const result = await insertRapReq.query(qRap);
        const newId = result.recordset[0]?.insertedId;

        // 2. INSERT INTO Hijz (حیجز) table on BOTH servers (62.201.232.190 & 62.201.232.90)
        let hijzRes = { r190: { success: false }, r90: { success: false } };
        try {
            hijzRes = await insertHijzToBothServers({
                Auto_No: b.A,
                Place_: tabloVal,
                Car_Plet: bashVal,
                Date_Releasing: dateStr,
                Reg_Name: b.G,
                car_Note: b.N,
                UUser: userName,
                p: placeVal,
                B: barad1,
                C: barad2
            });
            console.log(`[RAPORT + HIJZ] Recorded car ${b.A} in RAP. Hijz status: 190=${hijzRes.r190?.success}, 90=${hijzRes.r90?.success}`);
        } catch (hijzErr) {
            console.error('[HIJZ INSERT ERROR]', hijzErr);
        }

        // Query the next available sequence for frontend
        const rNext = await pool.request().query(`SELECT ISNULL(MAX(S), 0) + 1 AS nextS FROM RAP`);
        const nextS = rNext.recordset[0]?.nextS || (sVal + 1);

        let hijzMsg = '';
        if (hijzRes.r190?.success && hijzRes.r90?.success) {
            hijzMsg = 'نیشانەی حجز لە هەردوو سێرڤەر (سەرەکی و یەدەگ) تۆمار کرا.';
        } else if (hijzRes.r190?.success && !hijzRes.r90?.success) {
            hijzMsg = 'نیشانەی حجز لە سێرڤەری سەرەکی تۆمار کرا؛ بەهۆی ئەوەی سێرڤەری یەدەگ لە ئێستادا ئۆفلاینە، خرایە نۆرەی ناردنی خۆکار و لەگەڵ کەوتنەوەکاری سێرڤەر ڕاستەوخۆ دەینێرێت.';
        } else if (!hijzRes.r190?.success && hijzRes.r90?.success) {
            hijzMsg = 'نیشانەی حجز لە سێرڤەری یەدەگ تۆمار کرا، بەڵام لە سێرڤەری سەرەکی کێشە هەبوو.';
        } else {
            hijzMsg = 'بەڵام لە کاتی تۆمارکردنی نیشانەی حجز کێشە ڕوویدا.';
        }

        res.json({
            success: true,
            id: newId,
            S: sVal,
            nextS,
            servers: {
                server190: hijzRes.r190,
                server90: hijzRes.r90
            },
            message: `ڕاپۆرت بە سەرکەوتوویی تۆمارکرا بە ژمارەی ڕۆشتوو (${sVal})، وە ${hijzMsg}`
        });
    } catch (err) {
        console.error('Save Raport error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/raport/update-t1', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const b = req.body || {};
        const isMgr = isManagerUser(req.session.user);

        if (!b.A || !String(b.A).trim()) {
            return res.status(400).json({ success: false, message: 'ژمارەی ئۆتۆمبێل دیاری نەکراوە' });
        }

        const updReq = pool.request()
            .input('A', sql.NVarChar, String(b.A || '').trim())
            .input('B', sql.NVarChar, String(b.B || '').trim())
            .input('C', sql.NVarChar, String(b.C || '').trim())
            .input('D', sql.NVarChar, String(b.D || '').trim())
            .input('E', sql.NVarChar, String(b.E || '0').trim())
            .input('F', sql.NVarChar, String(b.F || '').trim())
            .input('G', sql.NVarChar, String(b.G || '').trim())
            .input('H', sql.NVarChar, String(b.H || '').trim())
            .input('I', sql.NVarChar, String(b.I || '').trim())
            .input('J', sql.NVarChar, String(b.J || '').trim())
            .input('K', sql.NVarChar, String(b.K || '').trim())
            .input('L', sql.NVarChar, String(b.L || '').trim())
            .input('M', sql.NVarChar, String(b.M || '').trim());

        // Non-managers can only update today's T1 records; target strictly the latest matching ID
        const dateGuard = isMgr ? '' : 'AND CAST(DD AS DATE) = CAST(GETDATE() AS DATE)';
        const q = `
            UPDATE T1 SET
                I  = @D,
                P  = @E,
                L  = @F,
                R  = @G,
                S  = @H,
                W  = @I,
                X  = @J,
                AA = @K,
                BB = @L,
                E  = @M
            WHERE id = (
                SELECT TOP 1 id FROM T1
                WHERE REPLACE(A, ' ', '') = REPLACE(@A, ' ', '')
                  AND (@B = '' OR B = @B)
                  AND (@C = '' OR C = @C)
                  ${dateGuard}
                ORDER BY id DESC
            );
        `;

        const updRes = await updReq.query(q);
        auditLog('RAPORT_UPDATE_T1', {
            user: req.session.user.username,
            plate: String(b.A).trim(),
            rowsAffected: updRes.rowsAffected?.[0] || 0
        });
        res.json({ success: true, message: 'زانیارییەکان بە سەرکەوتوویی نوێکرانەوە' });
    } catch (err) {
        return sendSafeError(res, err, 'کێشە لە نوێکردنەوەی زانیارییەکان');
    }
});

app.get('/api/raport/:id', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const r = await pool.request()
            .input('id', sql.Int, parseInt(req.params.id, 10))
            .query(`SELECT TOP 1 * FROM RAP WHERE id = @id`);
        if (!r.recordset || r.recordset.length === 0) {
            return res.status(404).json({ success: false, message: 'ڕاپۆرت نەدۆزرایەوە' });
        }
        res.json({ success: true, data: r.recordset[0] });
    } catch (err) {
        console.error('Get Raport by ID error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── GOMRG (CUSTOMS) ────────────────────────────────────────────────
app.get('/api/gomrg/next-id', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const r = await pool.request().query(`SELECT ISNULL(MAX(IDD), 530000) + 1 AS nextIDD FROM Gomrg`);
        const nextIDD = r.recordset[0]?.nextIDD || 531577;

        const placesResult = await pool.request().query(`
            SELECT DISTINCT place FROM Gomrg 
            WHERE place IS NOT NULL AND place != '' AND place != '*' 
            ORDER BY place
        `);
        const places = placesResult.recordset.map(x => x.place);

        res.json({ success: true, nextIDD, places });
    } catch (err) {
        console.error('Next IDD error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/gomrg/search-va', requireAuth, async (req, res) => {
    try {
        const { car_n, plet, bash } = req.query;
        if (!car_n || !car_n.trim()) {
            return res.status(400).json({ success: false, message: 'تکایە ژمارەی ئۆتۆمبێل بنووسە' });
        }
        if (!plet || !plet.trim()) {
            return res.status(400).json({ success: false, message: 'تکایە تابلۆ (پارێزگا) دیاری بکە' });
        }
        if (!bash || !bash.trim()) {
            return res.status(400).json({ success: false, message: 'تکایە بەشی ئۆتۆمبێل دیاری بکە' });
        }

        const pool = await getPool();
        const cleanCarN = car_n.trim();
        const cleanPlet = plet.trim();
        const cleanBash = bash.trim();

        // ONLY Search in Taqega.dbo.VA (Database Taqega) by car_n + plet + bash
        const vaQuery = `
            SELECT TOP 1 * FROM [Taqega].[dbo].[VA]
            WHERE (
                REPLACE(auto_no, ' ', '') = REPLACE(@car_n, ' ', '') 
                OR auto_no = @car_n
                OR shassy = @car_n
            )
            AND (
                plet = @plet
                OR REPLACE(REPLACE(plet, N'ى', N'ی'), N'ك', N'ک') = REPLACE(REPLACE(@plet, N'ى', N'ی'), N'ك', N'ک')
                OR plet LIKE @pletLike
                OR REPLACE(plet, N'ى', N'ی') LIKE @pletLikeClean
            )
            AND (
                bash = @bash
                OR REPLACE(REPLACE(bash, N'ى', N'ی'), N'ك', N'ک') = REPLACE(REPLACE(@bash, N'ى', N'ی'), N'ك', N'ک')
                OR bash LIKE @bashLike
            )
            ORDER BY id DESC
        `;

        const reqVA = pool.request()
            .input('car_n', sql.NVarChar, cleanCarN)
            .input('plet', sql.NVarChar, cleanPlet)
            .input('pletLike', sql.NVarChar, `%${cleanPlet}%`)
            .input('pletLikeClean', sql.NVarChar, `%${cleanPlet.replace(/ى/g, 'ی')}%`)
            .input('bash', sql.NVarChar, cleanBash)
            .input('bashLike', sql.NVarChar, `%${cleanBash}%`);

        const result = await reqVA.query(vaQuery);

        if (result.recordset && result.recordset.length > 0) {
            const row = result.recordset[0];
            return res.json({
                success: true,
                source: 'VA',
                data: {
                    car_n: row.auto_no || cleanCarN,
                    bash: row.bash || cleanBash,
                    parezga: row.plet || cleanPlet,
                    car_type: row.car_type || '',
                    model: row.Model || row.model || '',
                    color: row.color || '',
                    shassy: (row.shassy && row.shassy.trim() !== '') ? row.shassy.trim() : '*',
                    Full_name: row.Name_ || '',
                    place: (row.CC || '').replace(/^تاقیگەی\s*/, '').replace(/^تاقیگەى\s*/, '').trim() || ''
                }
            });
        }

        return res.json({
            success: false,
            message: `هیچ داتایەک نەدۆزرایەوە بۆ ژمارەی (${cleanCarN}) - تابلۆی (${cleanPlet}) - بەشی (${cleanBash}) لە بەشی تاقیگە`
        });
    } catch (err) {
        console.error('Search VA error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/gomrg', requireAuth, async (req, res) => {
    try {
        const { q } = req.query;
        const pool = await getPool();
        let query = `SELECT TOP 100 id, IDD, car_n, shassy, Full_name, car_type, model, resoon, date_insert, user_, place, parezga, bash, qamara, AA, A_shassy, BB, CC, DD FROM Gomrg `;
        if (q && q.trim()) {
            query += `WHERE shassy LIKE @term OR car_n LIKE @term OR Full_name LIKE @term OR resoon LIKE @term OR CAST(IDD AS NVARCHAR) LIKE @term `;
        }
        query += `ORDER BY id DESC`;

        const request = pool.request();
        if (q && q.trim()) {
            request.input('term', sql.NVarChar, `%${q.trim()}%`);
        }
        const result = await request.query(query);
        res.json(result.recordset);
    } catch (err) {
        console.error('Gomrg error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/gomrg', requireAuth, async (req, res) => {
    try {
        const {
            IDD,
            place,
            date_insert,
            car_n,
            parezga,
            bash,
            car_type,
            model,
            AA,
            shassy,
            qamara,
            Full_name,
            A_shassy,
            BB,
            CC,
            DD,
            resoon
        } = req.body;

        const pool = await getPool();
        let user = (req.session.user && (req.session.user.username || req.session.user.name)) || 'بەهرە قادر سعید';
        if (/^[0-9\+\-\s]{5,}$/.test(user) && req.session.user && req.session.user.username && !/^[0-9\+\-\s]{5,}$/.test(req.session.user.username)) {
            user = req.session.user.username;
        }

        let targetIDD = parseInt(IDD, 10);
        if (isNaN(targetIDD) || targetIDD <= 0) {
            const maxR = await pool.request().query(`SELECT ISNULL(MAX(IDD), 530000) + 1 AS nextIDD FROM Gomrg`);
            targetIDD = maxR.recordset[0]?.nextIDD || 531577;
        }

        const insertDate = date_insert ? new Date(date_insert) : new Date();

        await pool.request()
            .input('IDD', sql.Int, targetIDD)
            .input('place', sql.NVarChar, (place || '').trim())
            .input('car_n', sql.NVarChar, (car_n || '').trim())
            .input('bash', sql.NVarChar, (bash || '').trim())
            .input('parezga', sql.NVarChar, (parezga || '').trim())
            .input('car_type', sql.NVarChar, (car_type || '').trim())
            .input('model', sql.NVarChar, (model || '').trim())
            .input('shassy', sql.NVarChar, (shassy || '*').trim())
            .input('qamara', sql.NVarChar, (qamara || '*').trim())
            .input('A_shassy', sql.NVarChar, (A_shassy || '*').trim())
            .input('Full_name', sql.NVarChar, (Full_name || '').trim())
            .input('resoon', sql.NVarChar, (resoon || '').trim())
            .input('date_insert', sql.Date, insertDate)
            .input('user_', sql.NVarChar, user)
            .input('AA', sql.NVarChar, (AA || '').trim())
            .input('BB', sql.NVarChar, (BB || '').trim())
            .input('CC', sql.NVarChar, (CC || '*').trim())
            .input('DD', sql.NVarChar, (DD || '').trim())
            .query(`INSERT INTO Gomrg (IDD, place, car_n, bash, parezga, car_type, model, shassy, qamara, A_shassy, Full_name, resoon, date_insert, user_, AA, BB, CC, DD)
                    VALUES (@IDD, @place, @car_n, @bash, @parezga, @car_type, @model, @shassy, @qamara, @A_shassy, @Full_name, @resoon, @date_insert, @user_, @AA, @BB, @CC, @DD)`);

        res.json({
            success: true,
            message: 'زانیارییەکانی گومرگ بە سەرکەوتوویی تۆمار کران',
            savedIDD: targetIDD,
            nextIDD: targetIDD + 1
        });
    } catch (err) {
        console.error('Add Gomrg error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── HIJZ (IMPOUND / SEIZURE) ───────────────────────────────────────
app.get('/api/hijz', requireAuth, async (req, res) => {
    try {
        const { q } = req.query;
        const pool = await getPool();
        let query = `SELECT TOP 100 idd, Auto_No, Place_, Car_Plet, Date_Releasing, Reg_Name, car_Note, UUser FROM Hijz `;
        if (q && q.trim()) {
            query += `WHERE Reg_Name LIKE @term OR Auto_No LIKE @term OR car_Note LIKE @term OR Place_ LIKE @term `;
        }
        query += `ORDER BY idd DESC`;

        const request = pool.request();
        if (q && q.trim()) {
            request.input('term', sql.NVarChar, `%${q.trim()}%`);
        }
        const result = await request.query(query);
        res.json(result.recordset);
    } catch (err) {
        console.error('Hijz error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── SEARCH IN VA FOR HIJZ FORM (BY PLATE+TABLO+BASH OR BY CHASSIS) ───
app.get('/api/hijz/search-va', requireAuth, async (req, res) => {
    try {
        const { car_n, plet, bash, chassis } = req.query;
        const rawChassis = (chassis || '').trim().toUpperCase();
        const rawCarN = (car_n || '').trim();

        if (!rawCarN && !rawChassis) {
            return res.status(400).json({ success: false, message: 'تکایە ژمارەی ئوتومبێل یان ژمارەی شاسی بنووسە' });
        }

        const pool = await getPool();
        const normKuJs = (s) => (s || '').trim()
            .replace(/ى/g, 'ی')
            .replace(/ي/g, 'ی')
            .replace(/ك/g, 'ک')
            .replace(/ه\u200C/g, 'ە');
        const normKuSql = (col) =>
            `REPLACE(REPLACE(REPLACE(REPLACE(LTRIM(RTRIM(${col})), N'ى', N'ی'), N'ي', N'ی'), N'ك', N'ک'), N'ه' + NCHAR(0x200C), N'ە')`;

        const cleanCarN = rawCarN
            .replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
            .replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
        const cleanCarNNoSpace = cleanCarN.replace(/\s+/g, '');
        const cleanChassis = rawChassis
            .replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
            .replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
        const cleanChassisNoSpace = cleanChassis.replace(/\s+/g, '');
        const cleanPlet = (plet || '').trim();
        const cleanBash = (bash || '').trim();

        let result;
        if (cleanChassis && !cleanCarN) {
            // Direct search in [Taqega].[dbo].[VA] by Chassis (ژمارەی شاسی)
            result = await pool.request()
                .input('ch', sql.NVarChar, cleanChassis)
                .input('chNs', sql.NVarChar, cleanChassisNoSpace)
                .query(`
                    SELECT TOP 1 * FROM [Taqega].[dbo].[VA]
                    WHERE UPPER(LTRIM(RTRIM(shassy))) = @ch
                       OR REPLACE(UPPER(LTRIM(RTRIM(shassy))), ' ', '') = @chNs
                    ORDER BY id DESC
                `);
        } else {
            const request = pool.request()
                .input('car_n', sql.NVarChar, cleanCarN)
                .input('car_n_ns', sql.NVarChar, cleanCarNNoSpace);

            let q = `
                SELECT TOP 1 * FROM [Taqega].[dbo].[VA]
                WHERE (
                    REPLACE(LTRIM(RTRIM(auto_no)), ' ', '') = @car_n_ns
                    OR LTRIM(RTRIM(auto_no)) = @car_n
                    OR REPLACE(UPPER(LTRIM(RTRIM(shassy))), ' ', '') = UPPER(@car_n_ns)
                    OR UPPER(LTRIM(RTRIM(shassy))) = UPPER(@car_n)
                )
            `;

            if (cleanPlet && cleanPlet !== '*' && cleanPlet !== 'هەموو') {
                request.input('plet', sql.NVarChar, cleanPlet);
                request.input('normPlet', sql.NVarChar, normKuJs(cleanPlet));
                q += ` AND (LTRIM(RTRIM(plet)) = @plet OR ${normKuSql('plet')} = @normPlet) `;
            }

            if (cleanBash && cleanBash !== '*' && cleanBash !== 'هەموو') {
                request.input('bash', sql.NVarChar, cleanBash);
                request.input('normBash', sql.NVarChar, normKuJs(cleanBash));
                q += ` AND (LTRIM(RTRIM(bash)) = @bash OR ${normKuSql('bash')} = @normBash) `;
            }

            q += ` ORDER BY id DESC `;
            result = await request.query(q);
        }

        if (result.recordset && result.recordset.length > 0) {
            const row = result.recordset[0];
            const carData = {
                auto_no: (row.auto_no || cleanCarN || '').trim(),
                plet: normKuJs(row.plet || cleanPlet || 'سلێمانی'),
                bash: normKuJs(row.bash || cleanBash || 'تایبەت'),
                shassy: (row.shassy || cleanChassis || '').trim().toUpperCase(),
                owner: (row.Name_ || '').trim(),
                barad: (row.AA || '').trim(),
                car_type: (row.car_type || '').trim(),
                model: String(row.Model || '').trim(),
                color: (row.color || '').trim(),
                resulat: (row.resulat || '').trim()
            };
            return res.json({
                success: true,
                found: true,
                source: 'VA',
                data: carData,
                car: carData
            });
        }

        // Fallback search in T1 (by chassis or plate)
        let rT1;
        if (cleanChassis && !cleanCarN) {
            rT1 = await pool.request()
                .input('ch', sql.NVarChar, cleanChassis)
                .input('chNs', sql.NVarChar, cleanChassisNoSpace)
                .query(`SELECT TOP 1 * FROM T1 WHERE UPPER(LTRIM(RTRIM(R))) = @ch OR REPLACE(UPPER(LTRIM(RTRIM(R))), ' ', '') = @chNs ORDER BY id DESC`);
        } else {
            rT1 = await pool.request()
                .input('plate', sql.NVarChar, cleanCarN)
                .input('plateNs', sql.NVarChar, cleanCarNNoSpace)
                .query(`SELECT TOP 1 * FROM T1 WHERE LTRIM(RTRIM(A)) = @plate OR REPLACE(LTRIM(RTRIM(A)), ' ', '') = @plateNs OR UPPER(LTRIM(RTRIM(R))) = UPPER(@plate) ORDER BY id DESC`);
        }

        if (rT1.recordset && rT1.recordset.length > 0) {
            const row = rT1.recordset[0];
            const carData = {
                auto_no: (row.A || cleanCarN || '').trim(),
                plet: normKuJs(row.B || cleanPlet || 'سلێمانی'),
                bash: normKuJs(row.C || cleanBash || 'تایبەت'),
                shassy: (row.R || cleanChassis || '').trim().toUpperCase(),
                owner: (row.G || '').trim(),
                barad: (row.E || row.GG || '').trim(),
                car_type: (row.I || '').trim(),
                model: String(row.P || '').trim(),
                color: (row.L || '').trim()
            };
            return res.json({
                success: true,
                found: true,
                source: 'T1',
                data: carData,
                car: carData
            });
        }

        return res.json({
            success: true,
            found: false,
            message: 'ئەم ئۆتۆمبێلە لە زانیارییەکانی تاقیگە (VA) نەدۆزرایەوە، تکایە خۆت بە دەستی پڕی بکەرەوە.'
        });
    } catch (err) {
        console.error('Hijz search VA error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/hijz', requireAuth, async (req, res) => {
    try {
        const { Auto_No, Place_, Car_Plet, Date_Releasing, Reg_Name, car_Note, owner_name, Barad1, Barad2 } = req.body;
        if (!Auto_No || !String(Auto_No).trim()) {
            return res.status(400).json({ success: false, message: 'تکایە ژمارەی ئۆتۆمبێل بنووسە' });
        }
        if (!Reg_Name || !String(Reg_Name).trim()) {
            return res.status(400).json({ success: false, message: 'تکایە ژمارەی شاسی بنووسە' });
        }
        if (!car_Note || !String(car_Note).trim()) {
            return res.status(400).json({ success: false, message: 'تکایە ووردەکاری ڕاگرتنی کار بنووسە' });
        }

        const user = req.session.user.name || req.session.user.username || 'سیستەم';
        const userPlace = req.session.user.place || 'بێستون';

        // Format car_Note with owner name if provided, truncated to max 200 chars
        let finalNote = String(car_Note || '').trim();
        if (owner_name && String(owner_name).trim()) {
            const cleanOwner = String(owner_name).trim();
            if (!finalNote.includes(cleanOwner)) {
                finalNote = `خاوەن: ${cleanOwner} - ${finalNote}`;
            }
        }
        if (finalNote.length > 200) {
            finalNote = finalNote.substring(0, 197) + '...';
        }

        const cleanChassis = String(Reg_Name).trim().toUpperCase();

        const { r190, r90 } = await insertHijzToBothServers({
            Auto_No,
            Place_,
            Car_Plet,
            Date_Releasing,
            Reg_Name: cleanChassis,
            car_Note: finalNote,
            UUser: user,
            p: userPlace,
            B: Barad1,
            C: Barad2
        });

        if (!r190.success && !r90.success) {
            return res.status(500).json({
                success: false,
                message: 'شکست لە تۆمارکردنی نیشانەی حجز لە هەردوو سێرڤەر، تکایە دووبارە هەوڵبدەرەوە'
            });
        }

        let message = 'نیشانەی حجز بە سەرکەوتوویی لە هەردوو سێرڤەر (سەرەکی و یەدەگ) تۆمار کرا';
        if (r190.success && !r90.success) {
            message = 'نیشانەی حجز لە سێرڤەری سەرەکی تۆمار کرا؛ بەهۆی ئەوەی سێرڤەری یەدەگ لە ئێستادا ئۆفلاینە، خرایە نۆرەی ناردنی خۆکار و لەگەڵ پەیوەستبوونەوە دەستبەجێ هاوکات دەکرێت.';
        } else if (!r190.success && r90.success) {
            message = 'نیشانەی حجز لە سێرڤەری یەدەگ تۆمار کرا، بەڵام لە سێرڤەری سەرەکی کێشە ڕوویدا.';
        }

        res.json({
            success: true,
            message,
            servers: {
                server190: { success: !!r190.success },
                server90: { success: !!r90.success, queued: !!r90.queued }
            }
        });
    } catch (err) {
        return sendSafeError(res, err, 'کێشە لە تۆمارکردنی نیشانەی حجز');
    }
});

// Hijz Sync Status & Trigger Endpoint
app.get('/api/hijz/sync-status', requireAuth, (req, res) => {
    const list = getPendingHijz90();
    res.json({
        pendingCount: list.length,
        items: list.map(x => ({ Auto_No: x.Auto_No, Reg_Name: x.Reg_Name, queuedAt: x.queuedAt }))
    });
});

app.post('/api/hijz/sync-now', requireAuth, async (req, res) => {
    try {
        const result = await syncPendingHijzTo90();
        res.json({
            success: true,
            ...result,
            message: result.error
                ? `سێرڤەری 90 تا ئێستاش ئۆفلاینە: ${result.error}`
                : `سەرکەوتووانە (${result.synced}) تۆمار هاوکات کران، (${result.remaining}) ماوەتەوە.`
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/hijz/:id', requireAuth, requireManager, async (req, res) => {
    try {
        const hijzId = parseInt(req.params.id, 10);
        if (!Number.isInteger(hijzId) || hijzId <= 0) {
            return res.status(400).json({ success: false, message: 'ژمارەی تۆمار نادروستە' });
        }

        const pool = await getPool();
        const itemRes = await pool.request()
            .input('id', sql.Int, hijzId)
            .query(`SELECT Auto_No, Place_, Car_Plet, Reg_Name FROM Hijz WHERE idd = @id`);
        const car = itemRes.recordset[0];

        // 1. Delete from Primary Server
        await pool.request()
            .input('id', sql.Int, hijzId)
            .query(`DELETE FROM Hijz WHERE idd = @id`);

        // 2. Also delete from Secondary Server matching exact VIN or exact (Auto_No + Place_ + Car_Plet)
        if (car && (car.Auto_No || car.Reg_Name)) {
            try {
                const pool90 = await getPool90();
                const req90 = pool90.request();
                let delQ = 'DELETE FROM Hijz WHERE 1=0 ';
                if (car.Reg_Name && car.Reg_Name.trim() && car.Reg_Name.trim() !== '*') {
                    req90.input('reg', sql.NVarChar, car.Reg_Name.trim());
                    delQ += ' OR UPPER(LTRIM(RTRIM(Reg_Name))) = UPPER(LTRIM(RTRIM(@reg))) ';
                }
                if (car.Auto_No && car.Auto_No.trim()) {
                    req90.input('auto', sql.NVarChar, car.Auto_No.trim());
                    req90.input('place', sql.NVarChar, (car.Place_ || '').trim());
                    req90.input('plet', sql.NVarChar, (car.Car_Plet || '').trim());
                    delQ += ` OR (Auto_No = @auto AND (@place = '' OR Place_ = @place) AND (@plet = '' OR Car_Plet = @plet)) `;
                }
                await req90.query(delQ);
                console.log(`[HIJZ DELETE] Also removed matching record from secondary server`);
            } catch (del90Err) {
                console.warn(`[HIJZ DELETE] Could not delete from secondary server:`, del90Err.message);
            }
        }
        auditLog('HIJZ_DELETED', {
            user: req.session.user.username,
            hijzId,
            plate: car?.Auto_No || '',
            chassis: car?.Reg_Name || '',
            ip: req.ip
        });
        res.json({ success: true, message: 'حیجزەکە بە سەرکەوتوویی لە هەردوو سێرڤەر لابرا' });
    } catch (err) {
        return sendSafeError(res, err, 'کێشە لە لابردنی حیجز');
    }
});

// ─── UNIQUE BARCODE GENERATOR (STRICT <= 10 CHARS & CRYPTO PRNG) ──────
async function generateUniqueBarcode(pool) {
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const digits = '23456789';
    const allChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let attempts = 0;
    while (attempts < 100) {
        attempts++;
        let randomStr = '';
        for (let i = 0; i < 6; i++) {
            randomStr += allChars.charAt(crypto.randomInt(allChars.length));
        }
        randomStr += digits.charAt(crypto.randomInt(digits.length));
        randomStr += letters.charAt(crypto.randomInt(letters.length));
        const arr = randomStr.split('').sort(() => 0.5 - Math.random());
        const candidate = ('TC' + arr.join('')).substring(0, 10); // Strictly 10 characters alphanumeric with letters & numbers

        const check = await pool.request()
            .input('bc', sql.NVarChar, candidate)
            .query(`SELECT TOP 1 id FROM T1 WHERE HH = @bc OR KK = @bc
                    UNION
                    SELECT TOP 1 id FROM T1_backup WHERE HH = @bc OR KK = @bc`);
        if (check.recordset.length === 0) {
            return candidate;
        }
    }
    const digitsFallback = String(Date.now()).slice(-8);
    return ('TC' + digitsFallback).substring(0, 10);
}

// ─── GET FRESH UNIQUE BARCODE ENDPOINT ────────────────────────────────
app.get('/api/barcode/generate', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const barcode = await generateUniqueBarcode(pool);
        res.json({ barcode });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── DIRECT SILENT PRINT TO WINDOWS DEFAULT PRINTER (NO BROWSER DIALOG) ──
const __directPrintPages = new Map();

function findHeadlessBrowserExe() {
    const candidates = [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
    ];
    for (const p of candidates) {
        if (fs.existsSync(p)) return p;
    }
    return null;
}

app.get('/api/print/temp/:token', (req, res) => {
    const ip = String(req.ip || req.socket?.remoteAddress || '');
    const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    if (!isLocal) return res.status(403).send('Forbidden');
    const entry = __directPrintPages.get(req.params.token);
    if (!entry) return res.status(404).send('Not found');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(entry.html);
});

app.post('/api/print/direct', express.json({ limit: '2mb' }), requireAuth, async (req, res) => {
    const osMod = require('os');
    const { execFile } = require('child_process');
    const execFileAsync = (file, args, opts = {}) => new Promise((resolve, reject) => {
        execFile(file, args, { windowsHide: true, timeout: 25000, ...opts }, (err, stdout, stderr) => {
            if (err) return reject(new Error((stderr || stdout || err.message || '').trim()));
            resolve({ stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() });
        });
    });

    const rawHtml = req.body && typeof req.body.html === 'string' ? req.body.html : '';
    const landscape = req.body && req.body.landscape !== undefined ? Boolean(req.body.landscape) : true;
    const copies = Math.max(1, Math.min(5, parseInt(req.body && req.body.copies, 10) || 1));
    if (!rawHtml.trim()) {
        return res.status(400).json({ success: false, error: 'ناوەڕۆکی چاپکردن بەتاڵە' });
    }

    const browserExe = findHeadlessBrowserExe();
    if (!browserExe) {
        return res.status(500).json({ success: false, error: 'وێبگەڕی Edge یان Chrome نەدۆزرایەوە بۆ چاپی ڕاستەوخۆ' });
    }

    const token = crypto.randomBytes(16).toString('hex');
    const tempPng = path.join(osMod.tmpdir(), `tc_print_${token}.png`);
    const tempProfile = path.join(osMod.tmpdir(), `tc_print_prof_${token}`);

    // Inject @page-equivalent padding so headless screenshot preserves exact 5mm 8mm margins
    const printCss = '<style>html,body{padding:5mm 8mm !important;background:#fff !important;box-sizing:border-box !important;}</style>';
    const htmlWithMargin = rawHtml.includes('</head>')
        ? rawHtml.replace('</head>', `${printCss}</head>`)
        : `${printCss}${rawHtml}`;

    __directPrintPages.set(token, { html: htmlWithMargin, createdAt: Date.now() });
    const ttlTimer = setTimeout(() => __directPrintPages.delete(token), 35000);

    try {
        const activePort = (typeof httpServer !== 'undefined' && httpServer && httpServer.address && httpServer.address()?.port) || PORT;
        const winSize = landscape ? '1123,794' : '794,1123';
        const url = `http://127.0.0.1:${activePort}/api/print/temp/${token}`;

        await execFileAsync(browserExe, [
            '--headless=new',
            '--disable-gpu',
            '--no-sandbox',
            '--disable-extensions',
            '--hide-scrollbars',
            `--user-data-dir=${tempProfile}`,
            '--run-all-compositor-stages-before-draw',
            '--virtual-time-budget=2500',
            `--window-size=${winSize}`,
            '--force-device-scale-factor=2',
            `--screenshot=${tempPng}`,
            url
        ]);

        if (!fs.existsSync(tempPng) || fs.statSync(tempPng).size === 0) {
            throw new Error('نەتوانرا وێنەی پەڕەکە بۆ چاپ دروست بکرێت');
        }

        const psScript = [
            'Add-Type -AssemblyName System.Drawing;',
            '$imgPath = $env:TC_PRINT_IMG;',
            '$isLandscape = ($env:TC_PRINT_LANDSCAPE -eq "1");',
            '$doc = New-Object System.Drawing.Printing.PrintDocument;',
            '$doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController;',
            'if (-not $doc.PrinterSettings.IsValid) { throw "NO_DEFAULT_PRINTER"; }',
            '$doc.DefaultPageSettings.Landscape = $isLandscape;',
            '$doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0);',
            '$img = [System.Drawing.Image]::FromFile($imgPath);',
            '$printed = $false;',
            '$doc.add_PrintPage({ param($s, $e)',
            '  $e.Graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic;',
            '  $e.Graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality;',
            '  $bounds = $e.PageBounds;',
            '  $ratio = [Math]::Min($bounds.Width / $img.Width, $bounds.Height / $img.Height);',
            '  $w = [int]([Math]::Round($img.Width * $ratio));',
            '  $h = [int]([Math]::Round($img.Height * $ratio));',
            '  $x = [int]($bounds.X + (($bounds.Width - $w) / 2));',
            '  $y = [int]($bounds.Y + (($bounds.Height - $h) / 2));',
            '  $e.Graphics.DrawImage($img, $x, $y, $w, $h);',
            '  $e.HasMorePages = $false;',
            '});',
            'try {',
            '  $reqCopies = [int]$env:TC_PRINT_COPIES;',
            '  if ($reqCopies -lt 1) { $reqCopies = 1; }',
            '  if ($doc.PrinterSettings.MaximumCopies -ge $reqCopies) {',
            '    $doc.PrinterSettings.Copies = $reqCopies;',
            '    $doc.Print();',
            '  } else {',
            '    for ($c = 0; $c -lt $reqCopies; $c++) { $doc.Print(); }',
            '  }',
            '  Write-Output $doc.PrinterSettings.PrinterName;',
            '} finally { $img.Dispose(); $doc.Dispose(); }'
        ].join(' ');

        const { stdout } = await execFileAsync('powershell.exe', [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle', 'Hidden',
            '-Command', psScript
        ], {
            env: {
                ...process.env,
                TC_PRINT_IMG: tempPng,
                TC_PRINT_LANDSCAPE: landscape ? '1' : '0',
                TC_PRINT_COPIES: String(copies)
            }
        });

        const printerName = (stdout || '').split(/\r?\n/).filter(Boolean).pop() || 'Default Printer';
        return res.json({ success: true, printer: printerName });
    } catch (err) {
        console.error('Direct print error:', err.message);
        const msg = err.message && err.message.includes('NO_DEFAULT_PRINTER')
            ? 'هیچ پرنتەرێکی سەرەکی (Default Printer) لە کۆمپیوتەر دانەنراوە'
            : ('کێشە لە چاپی ڕاستەوخۆ: ' + (err.message || 'هەڵەی نەزانراو'));
        return res.status(500).json({ success: false, error: msg });
    } finally {
        clearTimeout(ttlTimer);
        __directPrintPages.delete(token);
        try { if (fs.existsSync(tempPng)) fs.unlinkSync(tempPng); } catch (_) { }
        try { if (fs.existsSync(tempProfile)) fs.rmSync(tempProfile, { recursive: true, force: true }); } catch (_) { }
    }
});

// ─── PRINT RECORD QUERY (STRICT: PLATE + BASH + TABLO + TODAY'S DATE) ─
app.get('/api/register/print-record', requireAuth, async (req, res) => {
    try {
        const { plate, tablo, bash } = req.query;
        if (!plate || !tablo || !bash) {
            return res.status(400).json({ error: 'ژمارەی ئۆتۆمبێل، تابلۆ و بەش داواکراوە' });
        }
        const pool = await getPool();
        const cleanPlate = plate.trim();
        const cleanTablo = tablo.trim();
        const cleanBash = bash.trim();
        const normTablo = cleanTablo.replace(/ى/g, 'ی').replace(/ك/g, 'ک');
        const normBash = cleanBash.replace(/ى/g, 'ی').replace(/ك/g, 'ک');

        const currentUser = req.session?.user || req.user || {};
        const isAdmin = isManagerUser(currentUser);
        const dateFilter = isAdmin ? '' : 'AND (CAST(DD as date) = CAST(GETDATE() as date) OR CAST(EE as date) = CAST(GETDATE() as date))';

        // STRICT TODAY'S DATE FILTER: ( ژمارەی ئوتومبێل + بەش + تابلۆ یان پارێزگا + بەرواری ئەمڕۆ ) - bypassed for admin/user 9
        const query = `
            SELECT TOP 1 * FROM T1 
            WHERE (A = @plate OR REPLACE(A, ' ', '') = @plate)
              AND (B = @tablo OR REPLACE(B, N'ى', N'ی') = @normTablo)
              AND (C = @bash OR REPLACE(C, N'ى', N'ی') = @normBash)
              ${dateFilter}
            ORDER BY id DESC
        `;
        const result = await pool.request()
            .input('plate', sql.NVarChar, cleanPlate)
            .input('tablo', sql.NVarChar, cleanTablo)
            .input('normTablo', sql.NVarChar, normTablo)
            .input('bash', sql.NVarChar, cleanBash)
            .input('normBash', sql.NVarChar, normBash)
            .query(query);

        if (result.recordset.length === 0) {
            return res.status(404).json({
                found: false,
                error: 'ئەم ئوتومبێلە بەرواری ئەمڕۆی خەزن نەکراوە لە سیستەمدا! ناتوانرێت فۆڕمی بەتاڵ، تۆمارنەکراو یاخود ڕۆژانی تر چاپ بکرێت.'
            });
        }

        const row = result.recordset[0];
        res.json({
            found: true,
            record: row,
            ...row
        });
    } catch (err) {
        res.status(500).json({ found: false, error: err.message });
    }
});

// ─── ADMIN DELETE VEHICLE (T1) ───────────────────────────────────────
app.delete('/api/register/:id', requireAuth, async (req, res) => {
    try {
        const user = req.session.user;
        const perm = (user.permission || '').toUpperCase();
        if (perm !== 'ADMIN' && perm !== 'MANAGER' && perm !== 'CC' && user.username !== '9') {
            return res.status(403).json({ success: false, message: 'تەنها ئەدمین بۆی هەیە تۆمارەکان بسڕێتەوە!' });
        }

        const pool = await getPool();
        const result = await pool.request()
            .input('id', sql.Int, req.params.id)
            .query(`DELETE FROM T1 WHERE id = @id`);

        res.json({ success: true, message: `تۆمارەکە لە لایەن ئەدمینەوە بە سەرکەوتوویی سڕایەوە (ID: ${req.params.id})` });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── FIND SPECIFIC VEHICLE IN T1 (FOR TODAY'S CORRECTION / UPDATE) ───────
app.get('/api/register/find-t1', requireAuth, async (req, res) => {
    try {
        const { plate, tablo, bash, chassis, barcode } = req.query;
        if (!plate && !chassis && !barcode) {
            return res.status(400).json({ success: false, message: 'تکایە ژمارەی تابلۆ یان شاسی بنووسە بۆ گەڕان.' });
        }

        const pool = await getPool();
        const cleanPlate = (plate || '').trim();
        const cleanTablo = (tablo || '').trim();
        const cleanBash = (bash || '').trim();
        const cleanChassis = (chassis || '').trim().toUpperCase();
        const cleanBarcode = (barcode || '').trim().toUpperCase();

        const reqT1 = pool.request();
        let query = `
            SELECT TOP 1 *,
                   CASE 
                       WHEN TRY_CONVERT(date, DD) = CONVERT(date, GETDATE()) 
                         OR TRY_CONVERT(date, EE) = CONVERT(date, GETDATE()) 
                       THEN 1 ELSE 0 
                   END AS isTodaySql
            FROM T1
            WHERE 1=0
        `;

        if (cleanBarcode) {
            reqT1.input('t1Bc', sql.NVarChar, cleanBarcode);
            query += ` OR (HH = @t1Bc OR KK = @t1Bc OR R = @t1Bc) `;
        }

        if (cleanPlate && cleanTablo && cleanBash) {
            reqT1.input('t1Plate', sql.NVarChar, cleanPlate);
            reqT1.input('t1Tablo', sql.NVarChar, cleanTablo);
            const normTablo = cleanTablo.replace(/ى/g, 'ی').replace(/ك/g, 'ک');
            reqT1.input('normT1Tablo', sql.NVarChar, normTablo);

            reqT1.input('t1Bash', sql.NVarChar, cleanBash);
            const normBash = cleanBash.replace(/ى/g, 'ی').replace(/ك/g, 'ک');
            reqT1.input('normT1Bash', sql.NVarChar, normBash);

            query += ` OR (
                (A = @t1Plate OR REPLACE(A, ' ', '') = @t1Plate)
                AND (B = @t1Tablo OR REPLACE(B, N'ى', N'ی') = @normT1Tablo)
                AND (C = @t1Bash OR REPLACE(C, N'ى', N'ی') = @normT1Bash)
            ) `;
        } else if (cleanPlate && !cleanTablo && !cleanBash) {
            reqT1.input('t1PlateOnly', sql.NVarChar, cleanPlate);
            query += ` OR (A = @t1PlateOnly OR REPLACE(A, ' ', '') = @t1PlateOnly) `;
        }

        if (cleanChassis && cleanChassis !== '*') {
            reqT1.input('t1Chassis', sql.NVarChar, cleanChassis);
            query += ` OR (UPPER(LTRIM(RTRIM(R))) = @t1Chassis OR UPPER(REPLACE(R, ' ', '')) = @t1Chassis) `;
        }

        query += ` ORDER BY id DESC `;

        const result = await reqT1.query(query);
        if (result.recordset.length === 0) {
            return res.json({
                found: false,
                message: 'هیچ ئۆتۆمبێلێک لە تۆمارکراوەکاندا نەدۆزرایەوە بەم زانیارییانە!'
            });
        }

        const r = result.recordset[0];

        // Check if chassis is in Hijz
        const ch = (r.R || '').trim().toUpperCase();
        if (ch) {
            const hCheck = await pool.request().input('rch', sql.NVarChar, ch).query(`SELECT TOP 1 * FROM Hijz WHERE Reg_Name = @rch`);
            if (hCheck.recordset.length > 0) {
                const h = hCheck.recordset[0];
                return res.json({
                    found: true,
                    isHijz: true,
                    message: 'ئەم ئوتومبێلە کاری بۆ ناکرێت لەبەر ئەوەی نیشانەی گلدانەوەی (حجز) لەسەرە و پەیوەندی بکەن بە سەرپەرشتیاری هۆبەی پشکنین',
                    hijz: {
                        idd: h.idd,
                        plate: h.Auto_No,
                        tablo: h.Place_,
                        bash: h.Car_Plet,
                        chassis: h.Reg_Name,
                        date: h.Date_Releasing,
                        note: h.car_Note,
                        officer: h.B,
                        user: h.UUser
                    }
                });
            }
        }

        const nowT1 = new Date();
        const datesTodayT1 = new Set([
            nowT1.toISOString().slice(0, 10),
            nowT1.toLocaleDateString('en-CA'),
            new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Baghdad' }).format(nowT1)
        ]);
        const regDate = r.DD ? new Date(r.DD).toISOString().slice(0, 10) : (r.EE ? new Date(r.EE).toISOString().slice(0, 10) : 'نەزانراو');
        const regDateLocal = r.DD ? new Date(r.DD).toLocaleDateString('en-CA') : '';
        const regEE = r.EE ? new Date(r.EE).toISOString().slice(0, 10) : '';
        const isToday = r.isTodaySql === 1 || datesTodayT1.has(regDate) || datesTodayT1.has(regDateLocal) || datesTodayT1.has(regEE);

        return res.json({
            found: true,
            source: 'T1',
            alreadyRegistered: true,
            isToday,
            date: regDate,
            data: {
                id: r.id,
                A: r.A || '',
                B: r.B || 'سلێمانی',
                C: r.C || 'تایبەت',
                D: r.D || '',
                To: (r.D && (r.D.includes('هاتووچۆ') || r.D.includes('پارێزگا'))) ? r.D : 'هاتووچۆی پارێزگای سلێمانی',
                FF: r.FF || '',
                GG: r.GG || '',
                E: r.E || '',
                F: r.F || '*',
                G: (r.G || '').trim(),
                H: (r.H || '').trim(),
                I: (r.I || '').trim(),
                J: (r.J || '').trim() || 'صالون',
                K: (r.K || '').trim() || 'بەنزین',
                L: (r.L || '').trim(),
                M: (r.M || '').trim() || 'ئۆتۆماتیک',
                N: r.N || 0,
                O: r.O || 0,
                P: r.P || 0,
                Q: r.Q || 0,
                R: (r.R || '').trim().toUpperCase(),
                S: r.S || 0,
                T: (r.T || '').trim() || 0,
                U: (r.U || '').trim(),
                V: (r.V || '').trim(),
                W: r.W || '*',
                X: r.X || '',
                Y: r.Y || 0,
                Z: r.Z || '',
                AA: r.AA || '*',
                BB: r.BB || '',
                CC: r.CC || 0,
                II: r.II || 0,
                JJ: r.JJ || 0,
                DD: regDate,
                HH: r.HH || r.KK || '',
                KK: r.KK || r.HH || '',
                Barcod: r.HH || r.KK || '',
                user: r.FF,
                updatedBy: r.GG
            }
        });
    } catch (err) {
        console.error('Find T1 error:', err);
        return sendSafeError(res, err, 'کێشەی سێرڤەر لە کاتی گەڕان');
    }
});

// ─── FIND VEHICLE FOR REGISTRATION FORM (TAQEGA & T1) ────────────────
app.get('/api/register/find', requireAuth, async (req, res) => {
    try {
        const { plate, tablo, bash, chassis, barcode } = req.query;
        if (!plate && !chassis && !barcode) return res.json(null);

        const pool = await getPool();
        const cleanPlate = (plate || '').trim();
        const cleanTablo = (tablo || '').trim();
        const cleanBash = (bash || '').trim();
        const cleanChassis = (chassis || '').trim().toUpperCase();
        const cleanBarcode = (barcode || '').trim().toUpperCase();

        // Kurdish/Arabic Unicode normalizer (ى/ي -> ی, ك -> ک, ه+ZWNJ -> ە)
        const normKuJs = (s) => (s || '').trim()
            .replace(/ى/g, 'ی')
            .replace(/ي/g, 'ی')
            .replace(/ك/g, 'ک')
            .replace(/ه\u200C/g, 'ە');
        const normKuSql = (col) =>
            `REPLACE(REPLACE(REPLACE(REPLACE(LTRIM(RTRIM(${col})), N'ى', N'ی'), N'ي', N'ی'), N'ك', N'ک'), N'ه' + NCHAR(0x200C), N'ە')`;

        // ─── 0. MANDATORY EARLY HIJZ PRE-CHECK (CHECK BEFORE VA & T1 TO MINIMIZE SERVER LOAD) ───
        // Check Condition 1: By (Plate + Tablo/Province + Bash)
        // Check Condition 2: By Chassis (Reg_Name = chassis)
        if ((cleanPlate && cleanTablo && cleanBash) || cleanChassis) {
            let hijzQuery = `SELECT TOP 1 idd, Auto_No, Place_, Car_Plet, Date_Releasing, Reg_Name, car_Note, UUser, B FROM Hijz WHERE 1=0 `;
            const hijzReq = pool.request();

            if (cleanPlate && cleanTablo && cleanBash) {
                hijzReq.input('hPlate', sql.NVarChar, cleanPlate);
                hijzReq.input('hTablo', sql.NVarChar, cleanTablo);
                hijzReq.input('normTablo', sql.NVarChar, normKuJs(cleanTablo));

                hijzReq.input('hBash', sql.NVarChar, cleanBash);
                hijzReq.input('normBash', sql.NVarChar, normKuJs(cleanBash));

                hijzQuery += ` OR (
                    (LTRIM(RTRIM(Auto_No)) = @hPlate OR REPLACE(LTRIM(RTRIM(Auto_No)), ' ', '') = REPLACE(@hPlate, ' ', ''))
                    AND (LTRIM(RTRIM(Place_)) = @hTablo OR ${normKuSql('Place_')} = @normTablo)
                    AND (LTRIM(RTRIM(Car_Plet)) = @hBash OR ${normKuSql('Car_Plet')} = @normBash)
                )`;
            }

            if (cleanChassis) {
                hijzReq.input('hChassis', sql.NVarChar, cleanChassis);
                hijzQuery += ` OR (Reg_Name = @hChassis OR REPLACE(Reg_Name, ' ', '') = @hChassis)`;
            }

            hijzQuery += ` ORDER BY idd DESC`;

            const hijzRes = await hijzReq.query(hijzQuery);
            if (hijzRes.recordset.length > 0) {
                const h = hijzRes.recordset[0];
                return res.json({
                    isHijz: true,
                    message: 'ئەم ئوتومبێلە کاری بۆ ناکرێت لەبەر ئەوەی نیشانەی گلدانەوەی لەسەرە و پەیوەندی بکەن بە سەرپەرشتیاری هۆبەی پشکنین',
                    hijz: {
                        idd: h.idd,
                        plate: h.Auto_No,
                        tablo: h.Place_,
                        bash: h.Car_Plet,
                        chassis: h.Reg_Name,
                        date: h.Date_Releasing,
                        note: h.car_Note,
                        officer: h.B,
                        user: h.UUser
                    }
                });
            }
        }

        // ─── 0.5 CHECK IF ALREADY REGISTERED IN T1 (FOR PLATE/CHASSIS SEARCH) ───
        if (!cleanBarcode && (cleanPlate || cleanChassis)) {
            const reqT1Check = pool.request();
            let t1CheckQuery = `SELECT TOP 1 * FROM T1 WHERE 1=0 `;

            if (cleanPlate && cleanTablo && cleanBash) {
                reqT1Check.input('cpPlate', sql.NVarChar, cleanPlate);
                reqT1Check.input('cpTablo', sql.NVarChar, cleanTablo);
                reqT1Check.input('normCpTablo', sql.NVarChar, normKuJs(cleanTablo));

                reqT1Check.input('cpBash', sql.NVarChar, cleanBash);
                reqT1Check.input('normCpBash', sql.NVarChar, normKuJs(cleanBash));

                t1CheckQuery += ` OR (
                    (LTRIM(RTRIM(A)) = @cpPlate OR REPLACE(LTRIM(RTRIM(A)), ' ', '') = REPLACE(@cpPlate, ' ', ''))
                    AND (LTRIM(RTRIM(B)) = @cpTablo OR ${normKuSql('B')} = @normCpTablo)
                    AND (LTRIM(RTRIM(C)) = @cpBash OR ${normKuSql('C')} = @normCpBash)
                )`;
            } else if (cleanPlate && !cleanTablo && !cleanBash) {
                reqT1Check.input('cpPlateOnly', sql.NVarChar, cleanPlate);
                t1CheckQuery += ` OR (A = @cpPlateOnly OR REPLACE(A, ' ', '') = @cpPlateOnly)`;
            }

            if (cleanChassis && cleanChassis !== '*') {
                reqT1Check.input('cpChassis', sql.NVarChar, cleanChassis);
                t1CheckQuery += ` OR (R = @cpChassis OR REPLACE(R, ' ', '') = @cpChassis)`;
            }

            t1CheckQuery += ` ORDER BY id DESC`;

            const t1CheckRes = await reqT1Check.query(t1CheckQuery);
            if (t1CheckRes.recordset.length > 0) {
                const existing = t1CheckRes.recordset[0];
                const now = new Date();
                const datesToday = new Set([
                    now.toISOString().slice(0, 10),
                    now.toLocaleDateString('en-CA'),
                    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Baghdad' }).format(now)
                ]);
                const regDate = existing.DD ? new Date(existing.DD).toISOString().slice(0, 10) : (existing.EE ? new Date(existing.EE).toISOString().slice(0, 10) : 'نەزانراو');
                const regDateLocal = existing.DD ? new Date(existing.DD).toLocaleDateString('en-CA') : '';
                const regEE = existing.EE ? new Date(existing.EE).toISOString().slice(0, 10) : '';
                const isToday = datesToday.has(regDate) || datesToday.has(regDateLocal) || datesToday.has(regEE);

                // Double check if this vehicle/chassis is in Hijz
                const ch = (existing.R || '').trim().toUpperCase();
                if (ch) {
                    const hCheck = await pool.request().input('rch', sql.NVarChar, ch).query(`SELECT TOP 1 * FROM Hijz WHERE Reg_Name = @rch`);
                    if (hCheck.recordset.length > 0) {
                        const h = hCheck.recordset[0];
                        return res.json({
                            isHijz: true,
                            message: 'ئەم ئوتومبێلە کاری بۆ ناکرێت لەبەر ئەوەی نیشانەی گلدانەوەی لەسەرە و پەیوەندی بکەن بە سەرپەرشتیاری هۆبەی پشکنین',
                            hijz: {
                                idd: h.idd,
                                plate: h.Auto_No,
                                tablo: h.Place_,
                                bash: h.Car_Plet,
                                chassis: h.Reg_Name,
                                date: h.Date_Releasing,
                                note: h.car_Note,
                                officer: h.B,
                                user: h.UUser
                            }
                        });
                    }
                }

                if (isToday) {
                    // Registered TODAY: return complete T1 record so it can be viewed and printed!
                    return res.json({
                        source: 'T1',
                        alreadyRegistered: true,
                        isToday: true,
                        date: regDate,
                        id: existing.id,
                        A: existing.A || '',
                        B: existing.B || 'سلێمانی',
                        C: existing.C || 'تایبەت',
                        D: existing.D || '',
                        To: (existing.D && (existing.D.includes('هاتووچۆ') || existing.D.includes('پارێزگا'))) ? existing.D : 'هاتووچۆی پارێزگای سلێمانی',
                        E: existing.E || '',
                        F: existing.F || '*',
                        G: (existing.G || '').trim(),
                        H: (existing.H || '').trim(),
                        I: (existing.I || '').trim(),
                        J: (existing.J || '').trim() || 'صالون',
                        K: (existing.K || '').trim() || 'بەنزین',
                        L: (existing.L || '').trim(),
                        M: (existing.M || '').trim() || 'ئۆتۆماتیک',
                        N: existing.N || 0,
                        O: existing.O || 0,
                        P: existing.P || 0,
                        Q: existing.Q || 0,
                        R: (existing.R || '').trim().toUpperCase(),
                        S: existing.S || 0,
                        T: existing.T || 0,
                        U: existing.U || '',
                        V: existing.V || '',
                        W: existing.W || '*',
                        X: existing.X || '',
                        Y: existing.Y || 0,
                        Z: existing.Z || '',
                        AA: existing.AA || '*',
                        BB: existing.BB || '',
                        CC: existing.CC || 0,
                        II: existing.II || 0,
                        JJ: existing.JJ || 0,
                        DD: regDate,
                        Barcod: existing.HH || existing.KK || '',
                        HH: existing.HH || existing.KK || '',
                        KK: existing.KK || existing.HH || '',
                        FF: existing.FF || '',
                        GG: existing.GG || '',
                        user: existing.GG || existing.FF
                    });
                } else {
                    // Registered on a past date: duplicate
                    return res.json({
                        alreadyRegistered: true,
                        isToday: false,
                        date: regDate,
                        id: existing.id,
                        plate: existing.A,
                        tablo: existing.B,
                        bash: existing.C,
                        chassis: existing.R,
                        user: existing.GG || existing.FF
                    });
                }
            }
        }

        // 1. SEARCH BY BARCODE (FOR BARCODE READERS & SCANNERS)
        if (cleanBarcode) {
            const bRes = await pool.request()
                .input('bc', sql.NVarChar, cleanBarcode)
                .query(`SELECT TOP 1 * FROM T1 WHERE HH = @bc OR KK = @bc OR R = @bc ORDER BY id DESC`);
            if (bRes.recordset.length > 0) {
                const r = bRes.recordset[0];

                // Double check if this vehicle/chassis is in Hijz
                const ch = (r.R || '').trim().toUpperCase();
                if (ch) {
                    const hCheck = await pool.request().input('rch', sql.NVarChar, ch).query(`SELECT TOP 1 * FROM Hijz WHERE Reg_Name = @rch`);
                    if (hCheck.recordset.length > 0) {
                        const h = hCheck.recordset[0];
                        return res.json({
                            isHijz: true,
                            message: 'ئەم ئوتومبێلە کاری بۆ ناکرێت لەبەر ئەوەی نیشانەی گلدانەوەی لەسەرە و پەیوەندی بکەن بە سەرپەرشتیاری هۆبەی پشکنین',
                            hijz: {
                                idd: h.idd,
                                plate: h.Auto_No,
                                tablo: h.Place_,
                                bash: h.Car_Plet,
                                chassis: h.Reg_Name,
                                date: h.Date_Releasing,
                                note: h.car_Note,
                                officer: h.B,
                                user: h.UUser
                            }
                        });
                    }
                }

                const nowBc = new Date();
                const datesTodayBc = new Set([
                    nowBc.toISOString().slice(0, 10),
                    nowBc.toLocaleDateString('en-CA'),
                    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Baghdad' }).format(nowBc)
                ]);
                const regDateBc = r.DD ? new Date(r.DD).toISOString().slice(0, 10) : (r.EE ? new Date(r.EE).toISOString().slice(0, 10) : '');
                const regDateLocalBc = r.DD ? new Date(r.DD).toLocaleDateString('en-CA') : '';
                const regEEBc = r.EE ? new Date(r.EE).toISOString().slice(0, 10) : '';
                const isTodayBc = datesTodayBc.has(regDateBc) || datesTodayBc.has(regDateLocalBc) || datesTodayBc.has(regEEBc);

                return res.json({
                    source: 'T1',
                    alreadyRegistered: true,
                    isToday: isTodayBc,
                    date: regDateBc,
                    id: r.id,
                    A: r.A || '',
                    B: r.B || 'سلێمانی',
                    C: r.C || 'تایبەت',
                    D: r.D || '',
                    E: r.E || '',
                    F: r.F || '*',
                    G: (r.G || '').trim(),
                    H: (r.H || '').trim(),
                    I: (r.I || '').trim(),
                    J: (r.J || '').trim() || 'صالون',
                    K: (r.K || '').trim() || 'بەنزین',
                    L: (r.L || '').trim(),
                    M: (r.M || '').trim() || 'ئۆتۆماتیک',
                    N: r.N || 0,
                    O: r.O || 0,
                    P: r.P || 0,
                    Q: r.Q || 0,
                    R: (r.R || '').trim().toUpperCase(),
                    S: r.S || 0,
                    T: (r.T || '').trim() || 0,
                    U: (r.U || '').trim(),
                    V: (r.V || '').trim(),
                    W: r.W || '*',
                    X: r.X || '',
                    Y: r.Y || 0,
                    Z: r.Z || '',
                    AA: r.AA || '*',
                    BB: r.BB || '',
                    CC: r.CC || 0,
                    II: r.II || 0,
                    JJ: r.JJ || 0,
                    DD: r.DD ? new Date(r.DD).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10),
                    HH: r.HH || r.KK || cleanBarcode,
                    KK: r.KK || r.HH || cleanBarcode,
                    Barcod: r.HH || r.KK || cleanBarcode,
                    resulat: ''
                });
            } else {
                // Fallback: Query [Taqega].[dbo].[VA] by barcode
                const cleanBcFallback = cleanBarcode.replace(/\s+/g, '').toUpperCase();
                const decodedBcFallback = decodeKurdishBarcode(cleanBarcode);
                const vaBcReq = pool.request()
                    .input('bc', sql.NVarChar, cleanBarcode)
                    .input('bcClean', sql.NVarChar, cleanBcFallback)
                    .input('bcDecoded', sql.NVarChar, decodedBcFallback)
                    .input('bcLike', '%' + cleanBcFallback + '%')
                    .input('decLike', '%' + decodedBcFallback + '%');
                const vaBcRes = await vaBcReq.query(`
                    SELECT TOP 1 * FROM [Taqega].[dbo].[VA]
                    WHERE (
                        Barcod = @bc
                        OR REPLACE(Barcod, ' ', '') = @bcClean
                        OR UPPER(Barcod) = @bcClean
                        OR UPPER(REPLACE(Barcod, ' ', '')) = @bcClean
                        OR REPLACE(Barcod, ' ', '') = @bcDecoded
                        OR UPPER(REPLACE(Barcod, ' ', '')) = @bcDecoded
                        OR NN = @bc
                        OR REPLACE(NN, ' ', '') = @bcClean
                        OR UPPER(NN) = @bcClean
                        OR UPPER(REPLACE(NN, ' ', '')) = @bcClean
                        OR REPLACE(NN, ' ', '') = @bcDecoded
                        OR CAST(Psulla AS nvarchar(50)) = @bc
                        OR CAST(Psulla AS nvarchar(50)) = @bcClean
                        OR CAST(Psulla AS nvarchar(50)) = @bcDecoded
                        OR auto_no = @bc
                        OR auto_no = @bcClean
                        OR auto_no = @bcDecoded
                        OR REPLACE(auto_no, ' ', '') = @bcClean
                        OR REPLACE(auto_no, ' ', '') = @bcDecoded
                        OR shassy = @bc
                        OR shassy = @bcClean
                        OR shassy = @bcDecoded
                        OR REPLACE(shassy, ' ', '') = @bcClean
                        OR REPLACE(shassy, ' ', '') = @bcDecoded
                        OR Barcod LIKE @bcLike
                        OR Barcod LIKE @decLike
                        OR NN LIKE @bcLike
                        OR NN LIKE @decLike
                    )
                    ORDER BY id DESC
                `);
                if (vaBcRes.recordset.length > 0) {
                    const r = vaBcRes.recordset[0];
                    const foundChassis = (r.shassy || '').trim().toUpperCase();

                    // Check if found vehicle's chassis is in Hijz
                    if (foundChassis) {
                        const hCheck = await pool.request().input('vch', sql.NVarChar, foundChassis).query(`SELECT TOP 1 * FROM Hijz WHERE Reg_Name = @vch`);
                        if (hCheck.recordset.length > 0) {
                            const h = hCheck.recordset[0];
                            return res.json({
                                isHijz: true,
                                message: 'ئەم ئوتومبێلە کاری بۆ ناکرێت لەبەر ئەوەی نیشانەی گلدانەوەی لەسەرە و پەیوەندی بکەن بە سەرپەرشتیاری هۆبەی پشکنین',
                                hijz: {
                                    idd: h.idd,
                                    plate: h.Auto_No,
                                    tablo: h.Place_,
                                    bash: h.Car_Plet,
                                    chassis: h.Reg_Name,
                                    date: h.Date_Releasing,
                                    note: h.car_Note,
                                    officer: h.B,
                                    user: h.UUser
                                }
                            });
                        }
                    }

                    // Check if already registered in T1
                    let isAlreadyInT1Bc = false;
                    let dupT1Bc = null;
                    const chkPlateBc = (r.auto_no || '').trim();
                    const chkTabloBc = (r.plet ? r.plet.replace(/ى/g, 'ی') : 'سلێمانی').trim();
                    const chkBashBc = (r.bash || 'تایبەت').trim();
                    const chkBarcodeBc = (r.Barcod || r.NN || cleanBarcode || '').trim().toUpperCase();

                    const chkReqBc = pool.request();
                    let chkQueryBc = `SELECT TOP 1 id, A, B, C, R, DD, EE, FF, GG, HH, KK FROM T1 WHERE 1=0 `;
                    let hasChkCondBc = false;

                    if (chkPlateBc && chkTabloBc && chkBashBc) {
                        hasChkCondBc = true;
                        chkReqBc.input('chkPlate', sql.NVarChar, chkPlateBc);
                        chkReqBc.input('chkTablo', sql.NVarChar, chkTabloBc);
                        const normChkTabloBc = chkTabloBc.replace(/ى/g, 'ی').replace(/ك/g, 'ک');
                        chkReqBc.input('normChkTablo', sql.NVarChar, normChkTabloBc);
                        chkReqBc.input('chkBash', sql.NVarChar, chkBashBc);
                        const normChkBashBc = chkBashBc.replace(/ى/g, 'ی').replace(/ك/g, 'ک');
                        chkReqBc.input('normChkBash', sql.NVarChar, normChkBashBc);

                        chkQueryBc += ` OR (
                            (A = @chkPlate OR REPLACE(A, ' ', '') = @chkPlate)
                            AND (B = @chkTablo OR REPLACE(REPLACE(B, N'ى', N'ی'), N'ك', N'ک') = @normChkTablo)
                            AND (C = @chkBash OR REPLACE(REPLACE(C, N'ى', N'ی'), N'ك', N'ک') = @normChkBash)
                        )`;
                    }

                    if (foundChassis && foundChassis !== '*') {
                        hasChkCondBc = true;
                        chkReqBc.input('chkChassis', sql.NVarChar, foundChassis);
                        chkQueryBc += ` OR (UPPER(LTRIM(RTRIM(R))) = @chkChassis OR UPPER(REPLACE(R, ' ', '')) = @chkChassis)`;
                    }

                    if (chkBarcodeBc && chkBarcodeBc !== '*') {
                        hasChkCondBc = true;
                        chkReqBc.input('chkBarcode', sql.NVarChar, chkBarcodeBc);
                        chkQueryBc += ` OR (UPPER(LTRIM(RTRIM(HH))) = @chkBarcode OR UPPER(LTRIM(RTRIM(KK))) = @chkBarcode)`;
                    }

                    if (hasChkCondBc) {
                        chkQueryBc += ` ORDER BY id DESC`;
                        const chkResBc = await chkReqBc.query(chkQueryBc);
                        if (chkResBc.recordset.length > 0) {
                            isAlreadyInT1Bc = true;
                            dupT1Bc = chkResBc.recordset[0];
                        }
                    }

                    return res.json({
                        source: 'Taqega',
                        id: r.id,
                        alreadyRegistered: isAlreadyInT1Bc,
                        t1Id: dupT1Bc ? dupT1Bc.id : null,
                        date: dupT1Bc ? (dupT1Bc.DD ? new Date(dupT1Bc.DD).toISOString().slice(0, 10) : (dupT1Bc.EE ? new Date(dupT1Bc.EE).toISOString().slice(0, 10) : 'نەزانراو')) : undefined,
                        user: dupT1Bc ? (dupT1Bc.GG || dupT1Bc.FF) : undefined,
                        isToday: dupT1Bc ? (dupT1Bc.DD && new Date(dupT1Bc.DD).toDateString() === new Date().toDateString()) : false,
                        A: r.auto_no || '',
                        B: r.plet ? r.plet.replace(/ى/g, 'ی') : 'سلێمانی',
                        C: r.bash || 'تایبەت',
                        D: r.CC || '',
                        E: '',
                        F: '*',
                        G: '',
                        H: '',
                        I: (r.car_type || '').trim(),
                        J: (r.Car_group || '').trim() || 'صالون',
                        K: (r.Feull || '').trim() || 'بەنزین',
                        L: (r.color || '').trim(),
                        M: (r.Gear || '').trim() === 'عادی' ? 'عادی' : 'ئۆتۆماتیک',
                        N: 4,
                        O: r.celender || 0,
                        P: r.Model || 0,
                        Q: 5,
                        R: foundChassis,
                        S: 0,
                        T: (r.mobile || '').trim() || 0,
                        U: '',
                        V: '',
                        W: '*',
                        X: '',
                        Y: 0,
                        Z: '',
                        AA: '*',
                        BB: '',
                        CC: 0,
                        II: 0,
                        JJ: 0,
                        DD: r.Date_ ? new Date(r.Date_).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10),
                        resulat: r.resulat || '',
                        Psulla: r.Psulla || '',
                        Barcod: '',
                        HH: '',
                        KK: ''
                    });
                }
            }
        }

        // 2. SEARCH BY VEHICLE (PLATE + PROVINCE + BASH) - 100% STRICT EXACT MATCH
        if (cleanPlate) {
            // A. Search in [Taqega].[dbo].[VA]
            const reqVa = pool.request().input('plate', sql.NVarChar, cleanPlate);
            let vaQuery = `
                SELECT TOP 1 * FROM [Taqega].[dbo].[VA]
                WHERE (
                    LTRIM(RTRIM(auto_no)) = @plate
                    OR REPLACE(LTRIM(RTRIM(auto_no)), ' ', '') = REPLACE(@plate, ' ', '')
                    OR Barcod = @plate
                    OR REPLACE(Barcod, ' ', '') = REPLACE(@plate, ' ', '')
                    OR UPPER(LTRIM(RTRIM(Barcod))) = UPPER(@plate)
                    OR NN = @plate
                    OR REPLACE(NN, ' ', '') = REPLACE(@plate, ' ', '')
                    OR UPPER(LTRIM(RTRIM(NN))) = UPPER(@plate)
                    OR shassy = @plate
                    OR REPLACE(shassy, ' ', '') = REPLACE(@plate, ' ', '')
                )
            `;

            if (cleanTablo) {
                reqVa.input('tablo', sql.NVarChar, cleanTablo);
                reqVa.input('normTablo', sql.NVarChar, normKuJs(cleanTablo));
                vaQuery += ` AND (LTRIM(RTRIM(plet)) = @tablo OR ${normKuSql('plet')} = @normTablo OR Barcod = @plate OR UPPER(LTRIM(RTRIM(Barcod))) = UPPER(@plate) OR NN = @plate) `;
            }

            if (cleanBash) {
                reqVa.input('bash', sql.NVarChar, cleanBash);
                reqVa.input('normBash', sql.NVarChar, normKuJs(cleanBash));
                vaQuery += ` AND (LTRIM(RTRIM(bash)) = @bash OR ${normKuSql('bash')} = @normBash OR Barcod = @plate OR UPPER(LTRIM(RTRIM(Barcod))) = UPPER(@plate) OR NN = @plate) `;
            }

            vaQuery += ` AND (
                LTRIM(RTRIM(resulat)) LIKE N'دەرچوو%'
                OR ${normKuSql('resulat')} LIKE N'دەرچوو%'
            ) ORDER BY id DESC `;
            const vaResult = await reqVa.query(vaQuery);

            if (vaResult.recordset.length > 0) {
                const r = vaResult.recordset[0];
                const foundChassis = (r.shassy || '').trim().toUpperCase();

                // Check if found vehicle's chassis is in Hijz
                if (foundChassis) {
                    const hCheck = await pool.request().input('vch', sql.NVarChar, foundChassis).query(`SELECT TOP 1 * FROM Hijz WHERE Reg_Name = @vch`);
                    if (hCheck.recordset.length > 0) {
                        const h = hCheck.recordset[0];
                        return res.json({
                            isHijz: true,
                            message: 'ئەم ئوتومبێلە کاری بۆ ناکرێت لەبەر ئەوەی نیشانەی گلدانەوەی لەسەرە و پەیوەندی بکەن بە سەرپەرشتیاری هۆبەی پشکنین',
                            hijz: {
                                idd: h.idd,
                                plate: h.Auto_No,
                                tablo: h.Place_,
                                bash: h.Car_Plet,
                                chassis: h.Reg_Name,
                                date: h.Date_Releasing,
                                note: h.car_Note,
                                officer: h.B,
                                user: h.UUser
                            }
                        });
                    }
                }

                // Check if already registered in T1
                let isAlreadyInT1 = false;
                let dupT1 = null;
                const chkPlate = (r.auto_no || cleanPlate || '').trim();
                const chkTablo = (r.plet ? r.plet.replace(/ى/g, 'ی') : (cleanTablo || 'سلێمانی')).trim();
                const chkBash = (r.bash || (cleanBash || 'تایبەت')).trim();
                const chkBarcode = (r.Barcod || r.NN || cleanBarcode || '').trim().toUpperCase();

                const chkReq = pool.request();
                let chkQuery = `SELECT TOP 1 id, A, B, C, R, DD, EE, FF, GG, HH, KK FROM T1 WHERE 1=0 `;
                let hasChkCond = false;

                if (chkPlate && chkTablo && chkBash) {
                    hasChkCond = true;
                    chkReq.input('chkPlate', sql.NVarChar, chkPlate);
                    chkReq.input('chkTablo', sql.NVarChar, chkTablo);
                    const normChkTablo = chkTablo.replace(/ى/g, 'ی').replace(/ك/g, 'ک');
                    chkReq.input('normChkTablo', sql.NVarChar, normChkTablo);
                    chkReq.input('chkBash', sql.NVarChar, chkBash);
                    const normChkBash = chkBash.replace(/ى/g, 'ی').replace(/ك/g, 'ک');
                    chkReq.input('normChkBash', sql.NVarChar, normChkBash);

                    chkQuery += ` OR (
                        (A = @chkPlate OR REPLACE(A, ' ', '') = @chkPlate)
                        AND (B = @chkTablo OR REPLACE(REPLACE(B, N'ى', N'ی'), N'ك', N'ک') = @normChkTablo)
                        AND (C = @chkBash OR REPLACE(REPLACE(C, N'ى', N'ی'), N'ك', N'ک') = @normChkBash)
                    )`;
                }

                if (foundChassis && foundChassis !== '*') {
                    hasChkCond = true;
                    chkReq.input('chkChassis', sql.NVarChar, foundChassis);
                    chkQuery += ` OR (UPPER(LTRIM(RTRIM(R))) = @chkChassis OR UPPER(REPLACE(R, ' ', '')) = @chkChassis)`;
                }

                if (chkBarcode && chkBarcode !== '*') {
                    hasChkCond = true;
                    chkReq.input('chkBarcode', sql.NVarChar, chkBarcode);
                    chkQuery += ` OR (UPPER(LTRIM(RTRIM(HH))) = @chkBarcode OR UPPER(LTRIM(RTRIM(KK))) = @chkBarcode)`;
                }

                if (hasChkCond) {
                    chkQuery += ` ORDER BY id DESC`;
                    const chkRes = await chkReq.query(chkQuery);
                    if (chkRes.recordset.length > 0) {
                        isAlreadyInT1 = true;
                        dupT1 = chkRes.recordset[0];
                    }
                }

                return res.json({
                    source: 'Taqega',
                    id: r.id,
                    alreadyRegistered: isAlreadyInT1,
                    t1Id: dupT1 ? dupT1.id : null,
                    date: dupT1 ? (dupT1.DD ? new Date(dupT1.DD).toISOString().slice(0, 10) : (dupT1.EE ? new Date(dupT1.EE).toISOString().slice(0, 10) : 'نەزانراو')) : undefined,
                    user: dupT1 ? (dupT1.GG || dupT1.FF) : undefined,
                    isToday: dupT1 ? (dupT1.DD && new Date(dupT1.DD).toDateString() === new Date().toDateString()) : false,
                    A: r.auto_no || cleanPlate,
                    B: r.plet ? r.plet.replace(/ى/g, 'ی') : (cleanTablo || 'سلێمانی'),
                    C: r.bash || (cleanBash || 'تایبەت'),
                    D: r.CC || '',
                    E: '',
                    F: '*',
                    G: '',
                    H: '',
                    I: (r.car_type || '').trim(),
                    J: (r.Car_group || '').trim() || 'صالون',
                    K: (r.Feull || '').trim() || 'بەنزین',
                    L: (r.color || '').trim(),
                    M: (r.Gear || '').trim() === 'عادی' ? 'عادی' : 'ئۆتۆماتیک',
                    N: 4,
                    O: r.celender || 0,
                    P: r.Model || 0,
                    Q: 5,
                    R: foundChassis,
                    S: 0,
                    T: (r.mobile || '').trim() || 0,
                    U: '', // تێبینی نابێت لە تەیبڵی ڤی ئەی بهێنرێتەوە
                    V: '',
                    W: '*',
                    X: '',
                    Y: 0,
                    Z: '',
                    AA: '*',
                    BB: '',
                    CC: 0,
                    II: 0, // اجور كشف نابێت لە تەیبڵی ڤی ئەی بهێنرێتەوە
                    JJ: 0,
                    DD: r.Date_ ? new Date(r.Date_).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10),
                    resulat: r.resulat || '',
                    Psulla: r.Psulla || '',
                    Barcod: '',
                    HH: '',
                    KK: ''
                });
            }

            // B. Search in [T1] with exact 100% match on (Plate + Province + Bash)
            const reqT1 = pool.request().input('plate', sql.NVarChar, cleanPlate);
            let t1Query = `SELECT TOP 1 * FROM T1 WHERE (LTRIM(RTRIM(A)) = @plate OR REPLACE(LTRIM(RTRIM(A)), ' ', '') = REPLACE(@plate, ' ', '')) `;
            if (cleanTablo) {
                reqT1.input('tablo', sql.NVarChar, cleanTablo);
                reqT1.input('normTablo', sql.NVarChar, normKuJs(cleanTablo));
                t1Query += ` AND (LTRIM(RTRIM(B)) = @tablo OR ${normKuSql('B')} = @normTablo) `;
            }
            if (cleanBash) {
                reqT1.input('bash', sql.NVarChar, cleanBash);
                reqT1.input('normBash', sql.NVarChar, normKuJs(cleanBash));
                t1Query += ` AND (LTRIM(RTRIM(C)) = @bash OR ${normKuSql('C')} = @normBash) `;
            }
            t1Query += ` ORDER BY id DESC `;

            const t1Result = await reqT1.query(t1Query);
            if (t1Result.recordset.length > 0) {
                const row = t1Result.recordset[0];
                const foundChassis = (row.R || '').trim().toUpperCase();

                // Check if found vehicle's chassis is in Hijz
                if (foundChassis) {
                    const hCheck = await pool.request().input('t1ch', sql.NVarChar, foundChassis).query(`SELECT TOP 1 * FROM Hijz WHERE Reg_Name = @t1ch`);
                    if (hCheck.recordset.length > 0) {
                        const h = hCheck.recordset[0];
                        return res.json({
                            isHijz: true,
                            message: 'ئەم ئوتومبێلە کاری بۆ ناکرێت لەبەر ئەوەی نیشانەی گلدانەوەی لەسەرە و پەیوەندی بکەن بە سەرپەرشتیاری هۆبەی پشکنین',
                            hijz: {
                                idd: h.idd,
                                plate: h.Auto_No,
                                tablo: h.Place_,
                                bash: h.Car_Plet,
                                chassis: h.Reg_Name,
                                date: h.Date_Releasing,
                                note: h.car_Note,
                                officer: h.B,
                                user: h.UUser
                            }
                        });
                    }
                }

                row.source = 'T1';
                return res.json(row);
            }

            // If plate search does not find 100% exact match on plate+province+bash, return null!
            return res.json(null);
        }

        // 3. SEARCH BY CHASSIS (ONLY WHEN NO PLATE WAS ENTERED)
        if (cleanChassis) {
            const chRes = await pool.request()
                .input('chassis', sql.NVarChar, cleanChassis)
                .query(`SELECT TOP 1 * FROM [Taqega].[dbo].[VA] WHERE shassy = @chassis ORDER BY id DESC`);

            if (chRes.recordset.length > 0) {
                const r = chRes.recordset[0];
                return res.json({
                    source: 'Taqega',
                    id: r.id,
                    A: r.auto_no || '',
                    B: r.plet ? r.plet.replace(/ى/g, 'ی') : 'سلێمانی',
                    C: r.bash || 'تایبەت',
                    D: r.CC || '',
                    E: '',
                    F: '*',
                    G: '',
                    H: '',
                    I: (r.car_type || '').trim(),
                    J: (r.Car_group || '').trim() || 'صالون',
                    K: (r.Feull || '').trim() || 'بەنزین',
                    L: (r.color || '').trim(),
                    M: (r.Gear || '').trim() === 'عادی' ? 'عادی' : 'ئۆتۆماتیک',
                    N: 4,
                    O: r.celender || 0,
                    P: r.Model || 0,
                    Q: 5,
                    R: (r.shassy || '').trim().toUpperCase(),
                    S: 0,
                    T: (r.mobile || '').trim() || 0,
                    U: '', // تێبینی نابێت لە تەیبڵی ڤی ئەی بهێنرێتەوە
                    V: '',
                    W: '*',
                    X: '',
                    Y: 0,
                    Z: '',
                    AA: '*',
                    BB: '',
                    CC: 0,
                    II: 0, // اجور كشف نابێت لە تەیبڵی ڤی ئەی بهێنرێتەوە
                    JJ: 0,
                    DD: r.Date_ ? new Date(r.Date_).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10),
                    resulat: r.resulat || '',
                    Barcod: '',
                    HH: '',
                    KK: ''
                });
            }

            const t1Ch = await pool.request()
                .input('chassis', sql.NVarChar, cleanChassis)
                .query(`SELECT TOP 1 * FROM T1 WHERE R = @chassis ORDER BY id DESC`);
            if (t1Ch.recordset.length > 0) {
                const row = t1Ch.recordset[0];
                row.source = 'T1';
                return res.json(row);
            }
        }

        return res.json(null);
    } catch (err) {
        console.error('Find vehicle error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── FIND VEHICLE IN TAQEGA.DBO.VA BY BARCODE (FOR BARCODE READER) ───────────
app.get('/api/register/find-va-barcode', requireAuth, async (req, res) => {
    try {
        const rawBarcode = (req.query.barcode || '').trim();
        if (!rawBarcode) {
            return res.json({ success: false, notFound: true, message: 'تۆمار نەکراوە' });
        }

        const pool = await getPool();
        const cleanBc = rawBarcode.replace(/\s+/g, '').toUpperCase();
        const decodedBc = decodeKurdishBarcode(rawBarcode);
        const bcLike = '%' + escapeLike(cleanBc) + '%';
        const decLike = '%' + escapeLike(decodedBc) + '%';

        // 1. Query [Taqega].[dbo].[VA] by Barcod, NN, Psulla, auto_no, or shassy
        const reqVA = pool.request()
            .input('bc', sql.NVarChar, rawBarcode)
            .input('bcClean', sql.NVarChar, cleanBc)
            .input('bcDecoded', sql.NVarChar, decodedBc)
            .input('bcLike', sql.NVarChar, bcLike)
            .input('decLike', sql.NVarChar, decLike);

        const qVA = `
            SELECT TOP 1 * FROM [Taqega].[dbo].[VA]
            WHERE (
                Barcod = @bc
                OR REPLACE(Barcod, ' ', '') = @bcClean
                OR UPPER(Barcod) = @bcClean
                OR UPPER(REPLACE(Barcod, ' ', '')) = @bcClean
                OR REPLACE(Barcod, ' ', '') = @bcDecoded
                OR UPPER(REPLACE(Barcod, ' ', '')) = @bcDecoded
                OR NN = @bc
                OR REPLACE(NN, ' ', '') = @bcClean
                OR UPPER(NN) = @bcClean
                OR UPPER(REPLACE(NN, ' ', '')) = @bcClean
                OR REPLACE(NN, ' ', '') = @bcDecoded
                OR CAST(Psulla AS nvarchar(50)) = @bc
                OR CAST(Psulla AS nvarchar(50)) = @bcClean
                OR CAST(Psulla AS nvarchar(50)) = @bcDecoded
                OR auto_no = @bc
                OR auto_no = @bcClean
                OR auto_no = @bcDecoded
                OR REPLACE(auto_no, ' ', '') = @bcClean
                OR REPLACE(auto_no, ' ', '') = @bcDecoded
                OR shassy = @bc
                OR shassy = @bcClean
                OR shassy = @bcDecoded
                OR REPLACE(shassy, ' ', '') = @bcClean
                OR REPLACE(shassy, ' ', '') = @bcDecoded
                OR Barcod LIKE @bcLike
                OR Barcod LIKE @decLike
                OR NN LIKE @bcLike
                OR NN LIKE @decLike
            )
            ORDER BY
                CASE
                    WHEN Barcod = @bc OR UPPER(REPLACE(Barcod, ' ', '')) = @bcClean OR UPPER(REPLACE(Barcod, ' ', '')) = @bcDecoded THEN 0
                    WHEN NN = @bc OR UPPER(REPLACE(NN, ' ', '')) = @bcClean OR UPPER(REPLACE(NN, ' ', '')) = @bcDecoded THEN 1
                    WHEN CAST(Psulla AS nvarchar(50)) = @bc OR CAST(Psulla AS nvarchar(50)) = @bcClean OR CAST(Psulla AS nvarchar(50)) = @bcDecoded THEN 2
                    WHEN shassy = @bc OR REPLACE(shassy, ' ', '') = @bcClean OR REPLACE(shassy, ' ', '') = @bcDecoded THEN 3
                    WHEN auto_no = @bc OR REPLACE(auto_no, ' ', '') = @bcClean OR REPLACE(auto_no, ' ', '') = @bcDecoded THEN 4
                    ELSE 5
                END,
                id DESC
        `;

        const rVA = await reqVA.query(qVA);
        let row = null;
        let source = 'VA';

        if (rVA.recordset && rVA.recordset.length > 0) {
            row = rVA.recordset[0];
            source = 'Taqega';
        } else {
            // Fallback: Query [T1] by KK, R (chassis), A (plate)
            const reqT1 = pool.request()
                .input('bc', sql.NVarChar, rawBarcode)
                .input('bcClean', sql.NVarChar, cleanBc)
                .input('bcDecoded', sql.NVarChar, decodedBc)
                .input('bcLike', sql.NVarChar, bcLike)
                .input('decLike', sql.NVarChar, decLike);

            const qT1 = `
                SELECT TOP 1 * FROM T1
                WHERE (
                    HH = @bc
                    OR REPLACE(HH, ' ', '') = @bcClean
                    OR UPPER(HH) = @bcClean
                    OR REPLACE(HH, ' ', '') = @bcDecoded
                    OR KK = @bc
                    OR REPLACE(KK, ' ', '') = @bcClean
                    OR UPPER(KK) = @bcClean
                    OR REPLACE(KK, ' ', '') = @bcDecoded
                    OR R = @bc
                    OR REPLACE(R, ' ', '') = @bcClean
                    OR REPLACE(R, ' ', '') = @bcDecoded
                    OR A = @bc
                    OR REPLACE(A, ' ', '') = @bcClean
                    OR REPLACE(A, ' ', '') = @bcDecoded
                    OR HH LIKE @bcLike
                    OR HH LIKE @decLike
                    OR KK LIKE @bcLike
                    OR KK LIKE @decLike
                )
                ORDER BY
                    CASE
                        WHEN HH = @bc OR UPPER(REPLACE(HH, ' ', '')) = @bcClean OR REPLACE(HH, ' ', '') = @bcDecoded THEN 0
                        WHEN KK = @bc OR UPPER(REPLACE(KK, ' ', '')) = @bcClean OR REPLACE(KK, ' ', '') = @bcDecoded THEN 1
                        WHEN R = @bc OR REPLACE(R, ' ', '') = @bcClean OR REPLACE(R, ' ', '') = @bcDecoded THEN 2
                        WHEN A = @bc OR REPLACE(A, ' ', '') = @bcClean OR REPLACE(A, ' ', '') = @bcDecoded THEN 3
                        ELSE 4
                    END,
                    id DESC
            `;

            const rT1 = await reqT1.query(qT1);
            if (rT1.recordset && rT1.recordset.length > 0) {
                row = rT1.recordset[0];
                source = 'T1';
            }
        }

        if (!row) {
            return res.json({ success: false, notFound: true, message: 'تۆمار نەکراوە' });
        }

        let carNo = (source === 'Taqega' ? row.auto_no : row.A) || '';
        carNo = carNo.trim();
        let tablo = (source === 'Taqega' ? row.plet : row.B) || '';
        tablo = tablo.replace(/ى/g, 'ی').trim();
        let bash = (source === 'Taqega' ? row.bash : row.C) || '';
        bash = bash.trim();
        let chassis = (source === 'Taqega' ? row.shassy : row.R) || '';
        chassis = chassis.trim().toUpperCase();

        const barcodeVal = source === 'Taqega' ? '' : ((row.HH || row.KK) || rawBarcode);

        const formattedData = source === 'Taqega' ? {
            source: 'Taqega',
            id: row.id,
            A: row.auto_no || '',
            B: row.plet ? row.plet.replace(/ى/g, 'ی') : 'سلێمانی',
            C: row.bash || 'تایبەت',
            D: row.CC || '',
            E: '',
            F: (row.FC && String(row.FC).trim() !== '' && String(row.FC).trim() !== '*') ? String(row.FC).trim() : '*',
            G: '',
            H: '',
            I: (row.car_type || '').trim(),
            J: (row.Car_group || '').trim() || 'صالون',
            K: (row.Feull || '').trim() || 'بەنزین',
            L: (row.color || '').trim(),
            M: (row.Gear || '').trim() === 'عادی' ? 'عادی' : 'ئۆتۆماتیک',
            N: 4,
            O: row.celender || 0,
            P: row.Model || 0,
            Q: 5,
            R: chassis,
            S: 0,
            T: (row.mobile || '').trim() || 0,
            U: '',
            V: '',
            W: '*',
            X: '',
            Y: 0,
            Z: '',
            AA: '*',
            BB: '',
            CC: 0,
            II: 0,
            JJ: 0,
            DD: row.Date_ ? new Date(row.Date_).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10),
            resulat: row.resulat || '',
            Psulla: row.Psulla || '',
            Barcod: '',
            HH: '',
            KK: ''
        } : {
            source: 'T1',
            id: row.id,
            A: row.A || '',
            B: row.B || 'سلێمانی',
            C: row.C || 'تایبەت',
            D: row.D || '',
            To: (row.D && (row.D.includes('هاتووچۆ') || row.D.includes('پارێزگا'))) ? row.D : 'هاتووچۆی پارێزگای سلێمانی',
            FF: row.FF || '',
            GG: row.GG || '',
            E: row.E || '',
            F: row.F || '*',
            G: (row.G || '').trim(),
            H: (row.H || '').trim(),
            I: (row.I || '').trim(),
            J: (row.J || '').trim() || 'صالون',
            K: (row.K || '').trim() || 'بەنزین',
            L: (row.L || '').trim(),
            M: (row.M || '').trim() || 'ئۆتۆماتیک',
            N: row.N || 0,
            O: row.O || 0,
            P: row.P || 0,
            Q: row.Q || 0,
            R: chassis,
            S: row.S || 0,
            T: row.T || 0,
            U: row.U || '',
            V: row.V || '',
            W: row.W || '*',
            X: row.X || '',
            Y: row.Y || 0,
            Z: row.Z || '',
            AA: row.AA || '*',
            BB: row.BB || '',
            CC: row.CC || 0,
            II: row.II || 0,
            JJ: row.JJ || 0,
            DD: row.DD ? new Date(row.DD).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10),
            Barcod: barcodeVal,
            HH: barcodeVal,
            KK: barcodeVal
        };

        // 2. CHECK HIJZ (گلدانەوە / حجز)
        let isHijz = false;
        let hijzInfo = null;
        let hijzQuery = `SELECT TOP 1 idd, Auto_No, Place_, Car_Plet, Date_Releasing, Reg_Name, car_Note, UUser, B FROM Hijz WHERE 1=0 `;
        const hijzReq = pool.request();
        let hasHijzCond = false;

        if (carNo && tablo && bash) {
            hasHijzCond = true;
            hijzReq.input('hPlate', sql.NVarChar, carNo);
            hijzReq.input('hTablo', sql.NVarChar, tablo);
            const normTablo = tablo.replace(/ى/g, 'ی').replace(/ك/g, 'ک');
            hijzReq.input('normTablo', sql.NVarChar, normTablo);

            hijzReq.input('hBash', sql.NVarChar, bash);
            const normBash = bash.replace(/ى/g, 'ی').replace(/ك/g, 'ک');
            hijzReq.input('normBash', sql.NVarChar, normBash);

            hijzQuery += ` OR (
                (Auto_No = @hPlate OR REPLACE(Auto_No, ' ', '') = @hPlate)
                AND (Place_ = @hTablo OR REPLACE(Place_, N'ى', N'ی') = @normTablo)
                AND (Car_Plet = @hBash OR REPLACE(Car_Plet, N'ى', N'ی') = @normBash)
            )`;
        }

        if (chassis && chassis !== '*') {
            hasHijzCond = true;
            hijzReq.input('hChassis', sql.NVarChar, chassis);
            hijzQuery += ` OR (UPPER(LTRIM(RTRIM(Reg_Name))) = @hChassis OR UPPER(REPLACE(Reg_Name, ' ', '')) = @hChassis)`;
        }

        if (hasHijzCond) {
            hijzQuery += ` ORDER BY idd DESC`;
            const hijzRes = await hijzReq.query(hijzQuery);
            if (hijzRes.recordset.length > 0) {
                isHijz = true;
                const h = hijzRes.recordset[0];
                const hDate = h.Date_Releasing ? (h.Date_Releasing instanceof Date ? h.Date_Releasing.toISOString().slice(0, 10) : String(h.Date_Releasing).slice(0, 10)) : '';
                hijzInfo = {
                    idd: h.idd,
                    plate: h.Auto_No,
                    tablo: h.Place_,
                    bash: h.Car_Plet,
                    chassis: h.Reg_Name,
                    date: hDate,
                    note: h.car_Note,
                    officer: h.B,
                    user: h.UUser
                };
            }

            // Also check 62.201.232.90 if not flagged in 190
            if (!isHijz) {
                try {
                    const p90 = await getPool90();
                    const req90 = p90.request();
                    let q90 = `SELECT TOP 1 idd, Auto_No, Place_, Car_Plet, Date_Releasing, Reg_Name, car_Note, UUser, B FROM Hijz WHERE 1=0 `;
                    if (carNo && tablo && bash) {
                        req90.input('hPlate90', sql.NVarChar, carNo);
                        req90.input('normTablo90', sql.NVarChar, tablo.replace(/ى/g, 'ی').replace(/ك/g, 'ک'));
                        req90.input('normBash90', sql.NVarChar, bash.replace(/ى/g, 'ی').replace(/ك/g, 'ک'));
                        q90 += ` OR (
                            (Auto_No = @hPlate90 OR REPLACE(Auto_No, ' ', '') = @hPlate90)
                            AND (REPLACE(Place_, N'ى', N'ی') = @normTablo90)
                            AND (REPLACE(Car_Plet, N'ى', N'ی') = @normBash90)
                        )`;
                    }
                    if (chassis && chassis !== '*') {
                        req90.input('hChassis90', sql.NVarChar, chassis);
                        q90 += ` OR (UPPER(LTRIM(RTRIM(Reg_Name))) = @hChassis90 OR UPPER(REPLACE(Reg_Name, ' ', '')) = @hChassis90)`;
                    }
                    q90 += ` ORDER BY idd DESC`;
                    const r90 = await req90.query(q90);
                    if (r90.recordset && r90.recordset.length > 0) {
                        isHijz = true;
                        const h = r90.recordset[0];
                        const hDate = h.Date_Releasing ? (h.Date_Releasing instanceof Date ? h.Date_Releasing.toISOString().slice(0, 10) : String(h.Date_Releasing).slice(0, 10)) : '';
                        hijzInfo = {
                            idd: h.idd,
                            plate: h.Auto_No,
                            tablo: h.Place_,
                            bash: h.Car_Plet,
                            chassis: h.Reg_Name,
                            date: hDate,
                            note: h.car_Note,
                            officer: h.B,
                            user: h.UUser,
                            sourceServer: 'سێرڤەری یەدەگ'
                        };
                    }
                } catch (e90) {
                    console.warn('⚠️ Hijz check on 62.201.232.90 skipped/failed:', e90.message);
                }
            }
        }

        // 3. CHECK DUPLICATE IN T1
        let isDuplicate = false;
        let dupDate = null;
        let dupUser = null;
        let dupId = null;

        if (source === 'Taqega') {
            let t1CheckQuery = `SELECT TOP 1 id, A, B, C, R, DD, EE, FF, GG, HH, KK FROM T1 WHERE 1=0 `;
            const t1Req = pool.request();
            let hasT1Cond = false;

            if (carNo && tablo && bash) {
                hasT1Cond = true;
                t1Req.input('cpPlate', sql.NVarChar, carNo);
                t1Req.input('cpTablo', sql.NVarChar, tablo);
                const normCpTablo = tablo.replace(/ى/g, 'ی').replace(/ك/g, 'ک');
                t1Req.input('normCpTablo', sql.NVarChar, normCpTablo);

                t1Req.input('cpBash', sql.NVarChar, bash);
                const normCpBash = bash.replace(/ى/g, 'ی').replace(/ك/g, 'ک');
                t1Req.input('normCpBash', sql.NVarChar, normCpBash);

                t1CheckQuery += ` OR (
                    (A = @cpPlate OR REPLACE(A, ' ', '') = @cpPlate)
                    AND (B = @cpTablo OR REPLACE(REPLACE(B, N'ى', N'ی'), N'ك', N'ک') = @normCpTablo)
                    AND (C = @cpBash OR REPLACE(REPLACE(C, N'ى', N'ی'), N'ك', N'ک') = @normCpBash)
                )`;
            }

            if (chassis && chassis !== '*') {
                hasT1Cond = true;
                t1Req.input('cpChassis', sql.NVarChar, chassis);
                t1CheckQuery += ` OR (UPPER(LTRIM(RTRIM(R))) = @cpChassis OR UPPER(REPLACE(R, ' ', '')) = @cpChassis)`;
            }

            if (barcodeVal && barcodeVal !== '*') {
                hasT1Cond = true;
                t1Req.input('cpBarcode', sql.NVarChar, String(barcodeVal).trim().toUpperCase());
                t1CheckQuery += ` OR (UPPER(LTRIM(RTRIM(HH))) = @cpBarcode OR UPPER(LTRIM(RTRIM(KK))) = @cpBarcode)`;
            }

            if (hasT1Cond) {
                t1CheckQuery += ` ORDER BY id DESC`;
                const t1Res = await t1Req.query(t1CheckQuery);
                if (t1Res.recordset.length > 0) {
                    const existing = t1Res.recordset[0];
                    isDuplicate = true;
                    dupId = existing.id;
                    dupDate = existing.DD ? new Date(existing.DD).toISOString().slice(0, 10) : (existing.EE ? new Date(existing.EE).toISOString().slice(0, 10) : 'نەزانراو');
                    dupUser = existing.GG || existing.FF;
                }
            }
        } else {
            // Found in T1 itself
            isDuplicate = true;
            dupId = row.id;
            dupDate = row.DD ? new Date(row.DD).toISOString().slice(0, 10) : (row.EE ? new Date(row.EE).toISOString().slice(0, 10) : 'نەزانراو');
            dupUser = row.GG || row.FF;
        }

        return res.json({
            success: true,
            source: source,
            id: row.id,
            t1Id: dupId,
            isHijz: isHijz,
            hijz: hijzInfo,
            message: isHijz ? 'ئەم ئوتومبێلە کاری بۆ ناکرێت لەبەر ئەوەی نیشانەی گلدانەوەی لەسەرە و پەیوەندی بکەن بە سەرپەرشتیاری هۆبەی پشکنین' : undefined,
            alreadyRegistered: isDuplicate,
            date: dupDate,
            user: dupUser,
            data: formattedData
        });
    } catch (err) {
        console.error('VA Barcode search error:', err);
        res.status(500).json({ success: false, message: 'هەڵە لە سێرڤەر: ' + err.message });
    }
});

// ─── REGISTER NEW VEHICLE (T1) ───────────────────────────────────────
app.post('/api/register', requireAuth, async (req, res) => {
    try {
        let {
            A, B, C, D, To, E, F, G, H, I, J, K, L, M, N, O, P, Q, R, S, T, U,
            V, W, X, Y, Z, AA, BB, CC, II, JJ, FF, GG, HH, DD, KK, Barcode
        } = req.body;

        if (!A && !R) {
            return res.status(400).json({ success: false, message: 'پێویستە لانی کەم ژمارەی تابلۆ یان شاسی دیاری بکرێت' });
        }

        const pool = await getPool();
        const user = req.session.user.name || req.session.user.username;
        const toAsciiDigits = str => String(str ?? '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).trim();

        const normKu = s => String(s || '').trim()
            .replace(/[يى]/g, 'ی')
            .replace(/[ك]/g, 'ک')
            .replace(/[ة]/g, 'ە')
            .replace(/[\u200B-\u200D\uFEFF]/g, '')
            .replace(/\s+/g, ' ');

        // ─── STRICT HIJZ BLOCK ON REGISTRATION ───
        const cleanA = (A || '').trim();
        const cleanB = (B || '').trim();
        const cleanC = (C || '').trim();
        const cleanR = (R || '').trim().toUpperCase();

        if ((cleanA && cleanB && cleanC) || cleanR) {
            let hq = `SELECT TOP 1 idd, Auto_No, Place_, Car_Plet, Reg_Name, car_Note, B FROM Hijz WHERE 1=0 `;
            const hReq = pool.request();
            if (cleanA && cleanB && cleanC) {
                hReq.input('hA', sql.NVarChar, cleanA);
                hReq.input('hB', sql.NVarChar, cleanB);
                hReq.input('normB', sql.NVarChar, cleanB.replace(/ى/g, 'ی').replace(/ك/g, 'ک'));
                hReq.input('hC', sql.NVarChar, cleanC);
                hReq.input('normC', sql.NVarChar, cleanC.replace(/ى/g, 'ی').replace(/ك/g, 'ک'));
                hq += ` OR ((Auto_No = @hA OR REPLACE(Auto_No, ' ', '') = @hA) AND (Place_ = @hB OR REPLACE(Place_, N'ى', N'ی') = @normB) AND (Car_Plet = @hC OR REPLACE(Car_Plet, N'ى', N'ی') = @normC))`;
            }
            if (cleanR) {
                hReq.input('hR', sql.NVarChar, cleanR);
                hq += ` OR (UPPER(LTRIM(RTRIM(Reg_Name))) = @hR OR UPPER(REPLACE(Reg_Name, ' ', '')) = @hR)`;
            }
            const hRes = await hReq.query(hq);
            if (hRes.recordset.length > 0) {
                return res.status(403).json({
                    success: false,
                    isHijz: true,
                    message: 'ئەم ئوتومبێلە کاری بۆ ناکرێت لەبەر ئەوەی نیشانەی گلدانەوەی لەسەرە و پەیوەندی بکەن بە سەرپەرشتیاری هۆبەی پشکنین'
                });
            }
        }

        // ─── STRICT DUPLICATE PREVENTION: (A + B + C) OR CHASSIS (R) CAN ONLY BE ENTERED ONCE ───
        if ((cleanA && cleanB && cleanC) || (cleanR && cleanR !== '*' && cleanR.length > 5)) {
            const dupReq = pool.request();
            let dupWhere = `WHERE 1=0`;
            if (cleanA && cleanB && cleanC) {
                dupReq.input('dA', sql.NVarChar, cleanA);
                dupReq.input('dB', sql.NVarChar, cleanB);
                dupReq.input('normB', sql.NVarChar, cleanB.replace(/ى/g, 'ی').replace(/ك/g, 'ک'));
                dupReq.input('dC', sql.NVarChar, cleanC);
                dupReq.input('normC', sql.NVarChar, cleanC.replace(/ى/g, 'ی').replace(/ك/g, 'ک'));
                dupWhere += ` OR (
                    (A = @dA OR REPLACE(A, ' ', '') = @dA)
                    AND (B = @dB OR REPLACE(REPLACE(B, N'ى', N'ی'), N'ك', N'ک') = @normB)
                    AND (C = @dC OR REPLACE(REPLACE(C, N'ى', N'ی'), N'ك', N'ک') = @normC)
                )`;
            }
            if (cleanR && cleanR !== '*' && cleanR.length > 5) {
                dupReq.input('dR', sql.NVarChar, cleanR);
                dupWhere += ` OR (UPPER(LTRIM(RTRIM(R))) = @dR OR UPPER(REPLACE(R, ' ', '')) = @dR)`;
            }
            const dupCheck = await dupReq.query(`SELECT TOP 1 id, A, B, C, R, DD, FF, GG FROM T1 ${dupWhere} ORDER BY id DESC`);

            if (dupCheck.recordset.length > 0) {
                const existing = dupCheck.recordset[0];
                const dateStr = existing.DD ? new Date(existing.DD).toISOString().slice(0, 10) : '';
                return res.status(409).json({
                    success: false,
                    isDuplicate: true,
                    message: `⚠️ ئەم ئوتومبێلە پێشتر تۆمارکراوە بەم زانیارییانە (ژمارە: ${existing.A} - تابلۆ: ${existing.B} - بەش: ${existing.C} - شاسی: ${existing.R}) لە بەرواری (${dateStr}) لە لایەن (${existing.GG || existing.FF || '-'}). هەموو ڕیکۆردێک تەنها یەکجار داخل دەکرێت و دووبارە قبوڵ ناکرێتەوە! لە کاتی پێویست دەبێت ئەدمین بیسڕێتەوە.`
                });
            }
        }

        // Validate and normalize B against parz table
        if (B && String(B).trim()) {
            const rawB = String(B).trim();
            const allParz = await pool.request().query(`SELECT par FROM parz WHERE par IS NOT NULL AND LEN(LTRIM(RTRIM(par))) > 0`);
            const normTargetB = normKu(rawB);
            const matched = allParz.recordset.find(r => normKu(r.par) === normTargetB);
            if (matched) {
                B = matched.par;
            }
        }

        // Validate and normalize H against Tbl_Operations table
        if (H && String(H).trim()) {
            const rawH = String(H).trim();
            const allOps = await pool.request().query(`SELECT Operation FROM Tbl_Operations WHERE Operation IS NOT NULL AND LEN(LTRIM(RTRIM(Operation))) > 0`);
            const normTargetH = normKu(rawH);
            const matched = allOps.recordset.find(r => normKu(r.Operation) === normTargetH);
            if (matched) {
                H = matched.Operation;
            }
        }

        // ─── UNIQUE BARCODE <= 10 CHARACTERS GUARANTEE (LETTERS & NUMBERS) ───
        let finalBarcode = (HH || KK || Barcode || '').trim().toUpperCase();
        const isValidBarcodeShape = (bc) => {
            if (!bc || bc.length !== 10) return false;
            if (bc === 'TC00000000' || bc.includes('*')) return false;
            return /[A-Z]/.test(bc) && /[0-9]/.test(bc);
        };

        if (!isValidBarcodeShape(finalBarcode)) {
            finalBarcode = await generateUniqueBarcode(pool);
        } else {
            const bcCheck = await pool.request().input('bc', sql.NVarChar, finalBarcode).query(
                `SELECT TOP 1 id FROM T1 WHERE HH = @bc OR KK = @bc UNION SELECT TOP 1 id FROM T1_backup WHERE HH = @bc OR KK = @bc`
            );
            if (bcCheck.recordset.length > 0) {
                finalBarcode = await generateUniqueBarcode(pool);
            }
        }

        // Auto-detect and prevent Model Year (P) and Inspection Fee (II) inversion
        let safeModel = toAsciiDigits(P != null ? String(P) : '0') || '0';
        let safeFee = toAsciiDigits(II != null ? String(II) : '0') || '0';
        const numP = parseInt(safeModel, 10);
        const numII = parseInt(safeFee, 10);
        if (!isNaN(numII) && numII >= 1950 && numII <= 2045 && (isNaN(numP) || numP < 1950 || numP > 2045)) {
            safeModel = String(numII);
            safeFee = (!isNaN(numP) && numP >= 1000 && numP <= 500000) ? String(numP) : '0';
        } else if (!isNaN(numP) && numP >= 5000 && (isNaN(numII) || numII < 1000)) {
            safeFee = String(numP);
            safeModel = (!isNaN(numII) && numII >= 1950 && numII <= 2045) ? String(numII) : '0';
        }

        const safeDoors = toAsciiDigits(N != null ? String(N) : '0') || '0';
        const safePistons = toAsciiDigits(O != null ? String(O) : '0') || '0';
        const safePassengers = toAsciiDigits(Q != null ? String(Q) : '0') || '0';
        const safeY = toAsciiDigits(Y != null ? String(Y) : '0') || '0';
        const safeCC = toAsciiDigits(CC != null ? String(CC) : '0') || '0';
        const safeJJ = toAsciiDigits(JJ != null ? String(JJ) : '0') || '0';

        const toDirectorate = String(To || D || 'هاتووچۆی پارێزگای سلێمانی').trim();
        const inspectionPlace = String(FF || req.session.user.place || '').trim();

        const insertRes = await pool.request()
            .input('A', sql.NVarChar, A || '')
            .input('B', sql.NVarChar, B || '')
            .input('C', sql.NVarChar, C || 'تایبەت')
            .input('D', sql.NVarChar, toDirectorate)
            .input('E', sql.NVarChar, E || '')
            .input('F', sql.NVarChar, F || '*')
            .input('G', sql.NVarChar, G || '')
            .input('H', sql.NVarChar, H || '')
            .input('I', sql.NVarChar, I || '')
            .input('J', sql.NVarChar, J || '')
            .input('K', sql.NVarChar, K || 'بەنزین')
            .input('L', sql.NVarChar, L || '')
            .input('M', sql.NVarChar, M || 'ئۆتۆماتیک')
            .input('N', sql.NVarChar, safeDoors)
            .input('O', sql.NVarChar, safePistons)
            .input('P', sql.NVarChar, safeModel)
            .input('Q', sql.NVarChar, safePassengers)
            .input('R', sql.NVarChar, (R || '').trim().toUpperCase().slice(0, 17))
            .input('S', sql.NVarChar, (S || '*').trim().toUpperCase().slice(0, 17))
            .input('T', sql.NVarChar, (toAsciiDigits(T || '0')).replace(/[^0-9]/g, '').slice(0, 11))
            .input('U', sql.NVarChar, U || '')
            .input('V', sql.NVarChar, V || '')
            .input('W', sql.NVarChar, W || '*')
            .input('X', sql.NVarChar, X || '')
            .input('Y', sql.NVarChar, safeY)
            .input('Z', sql.NVarChar, Z || '')
            .input('AA', sql.NVarChar, AA || '*')
            .input('BB', sql.NVarChar, BB || '')
            .input('CC', sql.NVarChar, safeCC)
            .input('II', sql.NVarChar, safeFee)
            .input('JJ', sql.NVarChar, safeJJ)
            .input('FF', sql.NVarChar, inspectionPlace)
            .input('GG', sql.NVarChar, req.session.user.name || req.session.user.username || '')
            .input('HH', sql.NVarChar, finalBarcode)
            .input('DD', sql.NVarChar, DD || new Date().toISOString().slice(0, 10))
            .input('KK', sql.NVarChar, finalBarcode)
            .query(`SET XACT_ABORT ON;
                    BEGIN TRY
                        BEGIN TRANSACTION;
                        INSERT INTO T1 (A, B, C, D, E, F, G, H, I, J, K, L, M, N, O, P, Q, R, S, T, U, V, W, X, Y, Z, AA, BB, CC, II, JJ, FF, GG, HH, DD, EE, KK)
                        VALUES (@A, @B, @C, @D, @E, @F, @G, @H, @I, @J, @K, @L, @M, @N, @O, @P, @Q, @R, @S, @T, @U, @V, @W, @X, @Y, @Z, @AA, @BB, @CC, @II, @JJ, @FF, @GG, @HH, @DD, GETDATE(), @KK);
                        DECLARE @newId INT = SCOPE_IDENTITY();

                        INSERT INTO T1_backup (A, B, C, D, E, F, G, H, I, J, K, L, M, N, O, P, Q, R, S, T, U, V, W, X, Y, Z, AA, BB, CC, II, JJ, FF, GG, HH, DD, EE, KK)
                        VALUES (@A, @B, @C, @D, @E, @F, @G, @H, @I, @J, @K, @L, @M, @N, @O, @P, @Q, @R, @S, @T, @U, @V, @W, @X, @Y, @Z, @AA, @BB, @CC, @II, @JJ, @FF, @GG, @HH, @DD, GETDATE(), @KK);
                        COMMIT TRANSACTION;
                        SELECT @newId AS newId;
                    END TRY
                    BEGIN CATCH
                        IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
                        THROW;
                    END CATCH;`);

        const newId = insertRes.recordset[0]?.newId;
        res.json({ success: true, message: 'ئوتومبێل بە سەرکەوتوویی تۆمارکرا', id: newId, barcode: finalBarcode });
    } catch (err) {
        return sendSafeError(res, err, 'کێشە لە تۆمارکردنی زانیارییەکانی ئوتومبێل');
    }
});

// ─── UPDATE VEHICLE IN T1 (ڕاستکردنەوەی زانیاری) ───────────────────────
app.put('/api/register/:id', requireAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id || isNaN(id)) {
            return res.status(400).json({ success: false, message: 'ناسنامەی ئوتومبێل نادروستە' });
        }

        const user = req.session.user;
        if (!user) {
            return res.status(401).json({ success: false, message: 'تکایە سەرەتا بچۆ ژوورەوە' });
        }

        const toAsciiDigits = str => String(str ?? '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).trim();

        let {
            A, B, C, D, To, E, F, G, H, I, J, K, L, M, N, O, P, Q, R, S, T, U,
            V, W, X, Y, Z, AA, BB, CC, II, JJ, FF, GG, HH, DD, KK, Barcode
        } = req.body;

        const pool = await getPool();
        const userName = user.name || user.username;

        // 1. Fetch current record from T1 to verify existence and check date
        const existingCheck = await pool.request()
            .input('chkId', sql.Int, id)
            .query(`
                SELECT id, A, B, C, R, HH, KK, DD, EE, FF,
                       CASE 
                           WHEN TRY_CONVERT(date, DD) = CONVERT(date, GETDATE()) 
                             OR TRY_CONVERT(date, EE) = CONVERT(date, GETDATE()) 
                             OR DATEDIFF(day, TRY_CONVERT(date, DD), GETDATE()) = 0
                             OR DATEDIFF(day, TRY_CONVERT(date, EE), GETDATE()) = 0
                           THEN 1 ELSE 0 
                       END AS isTodaySql,
                       CONVERT(varchar(10), DD, 120) AS ddStr,
                       CONVERT(varchar(10), EE, 120) AS eeStr,
                       CONVERT(varchar(10), GETDATE(), 120) AS sqlTodayStr
                FROM T1 
                WHERE id = @chkId
            `);

        if (existingCheck.recordset.length === 0) {
            return res.status(404).json({ success: false, message: 'ئەم ئۆتۆمبێلە لە تۆمارکراوەکاندا نەدۆزرایەوە!' });
        }

        const curRec = existingCheck.recordset[0];
        const now = new Date();
        const datesToday = new Set([
            curRec.sqlTodayStr,
            now.toISOString().slice(0, 10),
            now.toLocaleDateString('en-CA'),
            new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Baghdad' }).format(now)
        ].filter(Boolean));

        const recDD = curRec.ddStr || (curRec.DD ? new Date(curRec.DD).toISOString().slice(0, 10) : '');
        const recEE = curRec.eeStr || (curRec.EE ? new Date(curRec.EE).toISOString().slice(0, 10) : '');
        const isToday = curRec.isTodaySql === 1 || datesToday.has(recDD) || datesToday.has(recEE);

        // Strict enforcement: Only today's records can be corrected/updated!
        if (!isToday) {
            return res.status(403).json({
                success: false,
                message: `⛔ ڕاستکردنەوە تەنها بۆ تۆمارەکانی ئەمڕۆ ڕێگەپێدراوە! بەرواری تۆمارکردنی ئەم ئۆتۆمبێلە هی ئەمڕۆ نییە و دەستکاریکردنی قەدەغەیە.`
            });
        }

        const origDD = curRec.ddStr || (curRec.DD ? new Date(curRec.DD).toISOString().slice(0, 10) : (curRec.EE ? new Date(curRec.EE).toISOString().slice(0, 10) : now.toISOString().slice(0, 10)));

        // Prevent creating duplicate (Plate or Chassis) by checking other records in T1
        const cleanA = (A || '').trim();
        const cleanB = (B || '').trim();
        const cleanC = (C || '').trim();
        const cleanR = (R || '').trim().toUpperCase();

        if ((cleanA && cleanB && cleanC) || (cleanR && cleanR !== '*' && cleanR.length > 5)) {
            const dupReq = pool.request();
            dupReq.input('id', sql.Int, id);
            let dupWhere = `WHERE id != @id AND (1=0`;
            if (cleanA && cleanB && cleanC) {
                dupReq.input('dA', sql.NVarChar, cleanA);
                dupReq.input('dB', sql.NVarChar, cleanB);
                dupReq.input('normB', sql.NVarChar, cleanB.replace(/[يى]/g, 'ی').replace(/[ك]/g, 'ک'));
                dupReq.input('dC', sql.NVarChar, cleanC);
                dupReq.input('normC', sql.NVarChar, cleanC.replace(/[يى]/g, 'ی').replace(/[ك]/g, 'ک'));
                dupWhere += ` OR (
                    (A = @dA OR REPLACE(A, ' ', '') = @dA)
                    AND (B = @dB OR REPLACE(REPLACE(B, N'ى', N'ی'), N'ي', N'ی') = @normB)
                    AND (C = @dC OR REPLACE(REPLACE(C, N'ى', N'ی'), N'ي', N'ی') = @normC)
                )`;
            }
            if (cleanR && cleanR !== '*' && cleanR.length > 5) {
                dupReq.input('dR', sql.NVarChar, cleanR);
                dupWhere += ` OR (UPPER(LTRIM(RTRIM(R))) = @dR OR UPPER(REPLACE(R, ' ', '')) = @dR)`;
            }
            dupWhere += `)`;

            const dupCheck = await dupReq.query(`SELECT TOP 1 id, A, B, C, R FROM T1 ${dupWhere}`);
            if (dupCheck.recordset.length > 0) {
                return res.status(409).json({
                    success: false,
                    message: `⚠️ ناتوانرێت زانیارییەکان بگۆڕدرێن بۆ ئەم تابلۆ یان شاسییە، چونكە لە ئوتومبێلێکی تردا (ID: ${dupCheck.recordset[0].id}) تۆمارکراوە!`
                });
            }
        }

        // Validate and normalize B against parz table
        if (B && String(B).trim()) {
            const rawB = String(B).trim();
            const allParz = await pool.request().query(`SELECT par FROM parz WHERE par IS NOT NULL AND LEN(LTRIM(RTRIM(par))) > 0`);
            const normKu = s => String(s || '').trim()
                .replace(/[يى]/g, 'ی')
                .replace(/[ك]/g, 'ک')
                .replace(/[ة]/g, 'ە')
                .replace(/[\u200B-\u200D\uFEFF]/g, '')
                .replace(/\s+/g, ' ');
            const normTargetB = normKu(rawB);
            const matched = allParz.recordset.find(r => normKu(r.par) === normTargetB);
            if (matched) {
                B = matched.par;
            }
        }

        // Validate and normalize H against Tbl_Operations table
        if (H && String(H).trim()) {
            const rawH = String(H).trim();
            const allOps = await pool.request().query(`SELECT Operation FROM Tbl_Operations WHERE Operation IS NOT NULL AND LEN(LTRIM(RTRIM(Operation))) > 0`);
            const normKu = s => String(s || '').trim()
                .replace(/[يى]/g, 'ی')
                .replace(/[ك]/g, 'ک')
                .replace(/[ة]/g, 'ە')
                .replace(/[\u200B-\u200D\uFEFF]/g, '')
                .replace(/\s+/g, ' ');
            const normTargetH = normKu(rawH);
            const matched = allOps.recordset.find(r => normKu(r.Operation) === normTargetH);
            if (matched) {
                H = matched.Operation;
            }
        }

        // Auto-detect and prevent Model Year (P) and Inspection Fee (II) inversion
        let safeModel = toAsciiDigits(P != null ? String(P) : '0') || '0';
        let safeFee = toAsciiDigits(II != null ? String(II) : '0') || '0';
        const numP = parseInt(safeModel, 10);
        const numII = parseInt(safeFee, 10);
        if (!isNaN(numII) && numII >= 1950 && numII <= 2045 && (isNaN(numP) || numP < 1950 || numP > 2045)) {
            safeModel = String(numII);
            safeFee = (!isNaN(numP) && numP >= 1000 && numP <= 500000) ? String(numP) : '0';
        } else if (!isNaN(numP) && numP >= 5000 && (isNaN(numII) || numII < 1000)) {
            safeFee = String(numP);
            safeModel = (!isNaN(numII) && numII >= 1950 && numII <= 2045) ? String(numII) : '0';
        }

        const safeDoors = toAsciiDigits(N != null ? String(N) : '0') || '0';
        const safePistons = toAsciiDigits(O != null ? String(O) : '0') || '0';
        const safePassengers = toAsciiDigits(Q != null ? String(Q) : '0') || '0';
        const safeY = toAsciiDigits(Y != null ? String(Y) : '0') || '0';
        const safeCC = toAsciiDigits(CC != null ? String(CC) : '0') || '0';
        const safeJJ = toAsciiDigits(JJ != null ? String(JJ) : '0') || '0';

        const toDirectorate = String(To || D || 'هاتووچۆی پارێزگای سلێمانی').trim();
        const inspectionPlace = String(FF || curRec.FF || user.place || '').trim();
        const origA = String(curRec.A || '').trim();
        const origB = String(curRec.B || '').trim();
        const origC = String(curRec.C || '').trim();
        const origR = String(curRec.R || '').trim().toUpperCase();
        const origHH = String(curRec.HH || '').trim();
        const origKK = String(curRec.KK || '').trim();
        const origBc = origHH || origKK;
        const finalKK = String(HH || KK || Barcode || origBc || '').trim();

        await pool.request()
            .input('id', sql.Int, id)
            .input('A', sql.NVarChar, A || '')
            .input('B', sql.NVarChar, B || '')
            .input('C', sql.NVarChar, C || 'تایبەت')
            .input('D', sql.NVarChar, toDirectorate)
            .input('E', sql.NVarChar, E || '')
            .input('F', sql.NVarChar, F || '*')
            .input('G', sql.NVarChar, G || '')
            .input('H', sql.NVarChar, H || '')
            .input('I', sql.NVarChar, I || '')
            .input('J', sql.NVarChar, J || '')
            .input('K', sql.NVarChar, K || '')
            .input('L', sql.NVarChar, L || '')
            .input('M', sql.NVarChar, M || '')
            .input('N', sql.NVarChar, safeDoors)
            .input('O', sql.NVarChar, safePistons)
            .input('P', sql.NVarChar, safeModel)
            .input('Q', sql.NVarChar, safePassengers)
            .input('R', sql.NVarChar, (R || '').trim().toUpperCase().slice(0, 17))
            .input('S', sql.NVarChar, (S || '*').trim().toUpperCase().slice(0, 17))
            .input('T', sql.NVarChar, (toAsciiDigits(T || '0')).replace(/[^0-9]/g, '').slice(0, 11))
            .input('U', sql.NVarChar, U || '')
            .input('V', sql.NVarChar, V || '')
            .input('W', sql.NVarChar, W || '*')
            .input('X', sql.NVarChar, X || '')
            .input('Y', sql.NVarChar, safeY)
            .input('Z', sql.NVarChar, Z || '')
            .input('AA', sql.NVarChar, AA || '*')
            .input('BB', sql.NVarChar, BB || '')
            .input('CC', sql.NVarChar, safeCC)
            .input('II', sql.NVarChar, safeFee)
            .input('JJ', sql.NVarChar, safeJJ)
            .input('FF', sql.NVarChar, inspectionPlace)
            .input('GG', sql.NVarChar, userName)
            .input('HH', sql.NVarChar, finalKK)
            .input('KK', sql.NVarChar, finalKK)
            .input('origDD', sql.NVarChar, origDD)
            .input('origA', sql.NVarChar, origA)
            .input('origB', sql.NVarChar, origB)
            .input('origC', sql.NVarChar, origC)
            .input('origR', sql.NVarChar, origR)
            .input('origBc', sql.NVarChar, origBc)
            .query(`SET XACT_ABORT ON;
                    BEGIN TRY
                        BEGIN TRANSACTION;

                        UPDATE T1 SET
                            A=@A, B=@B, C=@C, D=@D, E=@E, F=@F, G=@G, H=@H, I=@I, J=@J,
                            K=@K, L=@L, M=@M, N=@N, O=@O, P=@P, Q=@Q, R=@R, S=@S, T=@T,
                            U=@U, V=@V, W=@W, X=@X, Y=@Y, Z=@Z, AA=@AA, BB=@BB, CC=@CC,
                            II=@II, JJ=@JJ, FF=@FF, GG=@GG, HH=@HH, KK=@KK
                        WHERE id = @id;

                        BEGIN TRY
                            DECLARE @bUpdated INT = 0;

                            IF (@origBc <> N'')
                            BEGIN
                                UPDATE T1_backup SET
                                    A=@A, B=@B, C=@C, D=@D, E=@E, F=@F, G=@G, H=@H, I=@I, J=@J,
                                    K=@K, L=@L, M=@M, N=@N, O=@O, P=@P, Q=@Q, R=@R, S=@S, T=@T,
                                    U=@U, V=@V, W=@W, X=@X, Y=@Y, Z=@Z, AA=@AA, BB=@BB, CC=@CC,
                                    II=@II, JJ=@JJ, FF=@FF, GG=@GG, HH=@HH, KK=@KK
                                WHERE HH = @origBc OR KK = @origBc;
                                SET @bUpdated = @@ROWCOUNT;
                            END

                            IF (@bUpdated = 0 AND @origR <> N'' AND @origR <> N'*')
                            BEGIN
                                UPDATE T1_backup SET
                                    A=@A, B=@B, C=@C, D=@D, E=@E, F=@F, G=@G, H=@H, I=@I, J=@J,
                                    K=@K, L=@L, M=@M, N=@N, O=@O, P=@P, Q=@Q, R=@R, S=@S, T=@T,
                                    U=@U, V=@V, W=@W, X=@X, Y=@Y, Z=@Z, AA=@AA, BB=@BB, CC=@CC,
                                    II=@II, JJ=@JJ, FF=@FF, GG=@GG, HH=@HH, KK=@KK
                                WHERE UPPER(LTRIM(RTRIM(R))) = @origR
                                  AND (TRY_CONVERT(date, DD) = TRY_CONVERT(date, @origDD) OR TRY_CONVERT(date, EE) = TRY_CONVERT(date, @origDD));
                                SET @bUpdated = @@ROWCOUNT;
                            END

                            IF (@bUpdated = 0 AND @origA <> N'')
                            BEGIN
                                UPDATE T1_backup SET
                                    A=@A, B=@B, C=@C, D=@D, E=@E, F=@F, G=@G, H=@H, I=@I, J=@J,
                                    K=@K, L=@L, M=@M, N=@N, O=@O, P=@P, Q=@Q, R=@R, S=@S, T=@T,
                                    U=@U, V=@V, W=@W, X=@X, Y=@Y, Z=@Z, AA=@AA, BB=@BB, CC=@CC,
                                    II=@II, JJ=@JJ, FF=@FF, GG=@GG, HH=@HH, KK=@KK
                                WHERE A = @origA AND B = @origB AND C = @origC
                                  AND (TRY_CONVERT(date, DD) = TRY_CONVERT(date, @origDD) OR TRY_CONVERT(date, EE) = TRY_CONVERT(date, @origDD));
                                SET @bUpdated = @@ROWCOUNT;
                            END

                            IF (@bUpdated = 0)
                            BEGIN
                                INSERT INTO T1_backup (A, B, C, D, E, F, G, H, I, J, K, L, M, N, O, P, Q, R, S, T, U, V, W, X, Y, Z, AA, BB, CC, II, JJ, FF, GG, HH, DD, EE, KK)
                                VALUES (@A, @B, @C, @D, @E, @F, @G, @H, @I, @J, @K, @L, @M, @N, @O, @P, @Q, @R, @S, @T, @U, @V, @W, @X, @Y, @Z, @AA, @BB, @CC, @II, @JJ, @FF, @GG, @HH, @origDD, GETDATE(), @KK);
                            END
                        END TRY
                        BEGIN CATCH
                            -- Do not fail T1 update if T1_backup sync fails
                        END CATCH;

                        COMMIT TRANSACTION;
                    END TRY
                    BEGIN CATCH
                        IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
                        THROW;
                    END CATCH;`);

        res.json({ success: true, message: 'زانیاری ئوتومبێل بە سەرکەوتوویی نوێکرایەوە' });
    } catch (err) {
        console.error('Update vehicle error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── DUPLICATES & ERRORS: SEARCH T1 BY VEHICLE PLATE (A) ORDERED BY DD ───
app.get('/api/duplicates/search-plate', requireAuth, async (req, res) => {
    try {
        const user = req.session.user || {};
        const perm = String(user.permission || '').trim().toUpperCase();
        if (!isManagerUser(user) && perm !== 'CC') {
            return res.status(403).json({ error: 'دەسەڵاتت نییە بۆ ئەم بەشە' });
        }
        const rawPlate = String(req.query.plate || '').trim().toUpperCase();
        if (!rawPlate) {
            return res.json({ records: [], count: 0 });
        }
        const pool = await getPool();
        const result = await pool.request()
            .input('plate', sql.NVarChar, rawPlate)
            .query(`SELECT * FROM T1 WHERE A = @plate ORDER BY DD`);
        res.json({
            records: result.recordset || [],
            count: (result.recordset || []).length
        });
    } catch (err) {
        console.error('Duplicates plate search error:', err);
        return sendSafeError(res, err, 'کێشە لە گەڕانی تۆمارەکان');
    }
});

// ─── DUPLICATES & ERRORS (MANAGER ONLY) ──────────────────────────────
app.get('/api/duplicates', requireAuth, requireManager, async (req, res) => {
    try {
        const pool = await getPool();
        const [dupChassis, dupPlates] = await Promise.all([
            pool.request().query(`
                SELECT TOP 50 R as chassis, COUNT(*) as cnt, MAX(I) as model, MAX(L) as color, MAX(G) as owner
                FROM T1 
                WHERE R IS NOT NULL AND R NOT IN ('', '*', '-', '.') 
                GROUP BY R 
                HAVING COUNT(*) > 1 
                ORDER BY cnt DESC
            `),
            pool.request().query(`
                SELECT TOP 50 A as plate, B as province, COUNT(*) as cnt, MAX(I) as model, MAX(G) as owner
                FROM T1 
                WHERE A IS NOT NULL AND A NOT IN ('', '*', '-', '.') 
                GROUP BY A, B 
                HAVING COUNT(*) > 1 
                ORDER BY cnt DESC
            `)
        ]);
        res.json({
            chassisDuplicates: dupChassis.recordset,
            plateDuplicates: dupPlates.recordset
        });
    } catch (err) {
        console.error('Duplicates error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── PERSONAL USER RECORDS (LOGGED-IN USER ONLY, TODAY'S RECORDS) ────
app.get('/api/personal-records', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const user = String(req.session.user.name || '').trim();
        const uid = String(req.session.user.username || '').trim();

        if (!user && !uid) {
            return res.json({
                records: [],
                stats: { totalEntered: 0, todayEntered: 0 }
            });
        }

        const reqDate = (req.query.date && typeof req.query.date === 'string') ? req.query.date.trim() : null;

        const recordsQuery = `
            DECLARE @targetDate DATE;
            IF (@reqDate IS NOT NULL AND @reqDate <> '')
                SET @targetDate = TRY_CAST(@reqDate AS DATE);
            IF (@targetDate IS NULL)
                SET @targetDate = CAST(GETDATE() AS DATE);

            SELECT id, A as plateNo, B as province, C as type, I as model, L as color, R as chassis, G as owner, DD as date, EE as time
            FROM T1 
            WHERE (LTRIM(RTRIM(GG)) = @u1 OR LTRIM(RTRIM(GG)) = @u2)
              AND (CAST(DD AS DATE) = @targetDate OR CAST(EE AS DATE) = @targetDate)
            ORDER BY id DESC;
        `;

        const statsQuery = `
            DECLARE @targetDate DATE;
            IF (@reqDate IS NOT NULL AND @reqDate <> '')
                SET @targetDate = TRY_CAST(@reqDate AS DATE);
            IF (@targetDate IS NULL)
                SET @targetDate = CAST(GETDATE() AS DATE);

            SELECT 
                COUNT(*) as totalEntered,
                SUM(CASE WHEN (CAST(DD as date) = @targetDate OR CAST(EE as date) = @targetDate) THEN 1 ELSE 0 END) as todayEntered
            FROM T1 
            WHERE (LTRIM(RTRIM(GG)) = @u1 OR LTRIM(RTRIM(GG)) = @u2);
        `;

        const [recordsRes, statsRes] = await Promise.all([
            pool.request()
                .input('u1', sql.NVarChar, user || uid)
                .input('u2', sql.NVarChar, uid || user)
                .input('reqDate', sql.NVarChar, reqDate)
                .query(recordsQuery),
            pool.request()
                .input('u1', sql.NVarChar, user || uid)
                .input('u2', sql.NVarChar, uid || user)
                .input('reqDate', sql.NVarChar, reqDate)
                .query(statsQuery)
        ]);

        res.json({
            records: recordsRes.recordset,
            stats: statsRes.recordset[0] || { totalEntered: 0, todayEntered: 0 }
        });
    } catch (err) {
        console.error('Personal records error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── STAFF & PLACES (SCOPED BY ROLE TO PREVENT PII DUMP) ─────────────
app.get('/api/staff-list', requireAuth, async (req, res) => {
    try {
        const pool = await getPool();
        const perm = String((req.session.user && req.session.user.permission) || '').trim().toUpperCase();
        const isMgr = isManagerUser(req.session.user) || perm === 'CC';
        const [users, places] = await Promise.all([
            isMgr
                ? pool.request().query(`SELECT id, User_id, Place_, Permission, AA FROM Tbl_User WHERE UU = N'User_' ORDER BY User_id`)
                : pool.request().query(`SELECT User_id FROM Tbl_User WHERE AA = 'Yes' AND UU = N'User_' ORDER BY User_id`),
            pool.request().query(`SELECT DISTINCT Place_ FROM Tbl_User WHERE Place_ IS NOT NULL AND Place_ NOT IN ('*', '') ORDER BY Place_`)
        ]);
res.json({
    users: users.recordset,
    places: places.recordset.map(x => x.Place_)
});
    } catch (err) {
    return sendSafeError(res, err, 'کێشە لە هێنانی لیستی کارمەندان');
}
});

// ─── UPDATE STAFF WORKPLACE (Tbl_User.Place_) ────────────────────────
app.post('/api/staff/update-place', requireAuth, async (req, res) => {
    try {
        const user = req.session.user || {};
        const perm = String(user.permission || '').trim().toUpperCase();
        if (!isManagerUser(user) && perm !== 'CC') {
            return res.status(403).json({ success: false, message: 'دەسەڵاتت نییە بۆ گۆڕینی شوێنی کارکردن!' });
        }
        const id = req.body && req.body.id !== undefined && req.body.id !== null && req.body.id !== '' ? req.body.id : null;
        const userId = String((req.body && req.body.userId) || '').trim();
        const place = String((req.body && req.body.place) || '').trim();
        if (!userId || !place) {
            return res.status(400).json({ success: false, message: 'تکایە ناوی کارمەند و شوێنی کارکردن هەڵبژێرە' });
        }
        const pool = await getPool();
        const request = pool.request()
            .input('userId', sql.NVarChar, userId)
            .input('place', sql.NVarChar, place);
        if (id) {
            await request
                .input('id', id)
                .query(`UPDATE Tbl_User SET Place_ = @place WHERE id = @id AND User_id = @userId`);
        } else {
            await request
                .query(`UPDATE Tbl_User SET Place_ = @place WHERE User_id = @userId`);
        }
        res.json({ success: true, message: 'شوێنی کارکردن بە سەرکەوتوویی نوێکرایەوە' });
    } catch (err) {
        console.error('staff/update-place error:', err);
        return res.status(500).json({ success: false, message: 'کێشە لە نوێکردنەوەی شوێنی کارکردن: ' + (err.message || '') });
    }
});

// ─── ADVANCED SEARCH ─────────────────────────────────────────────────
app.get('/api/advanced-search', requireAuth, async (req, res) => {
    try {
        const { plate, chassis, model, color, fuel, cylinders, year, province, type, owner, scope } = req.query;
        const currentUser = req.session.user || {};
        const isManager = isManagerUser(currentUser);
        const pool = await getPool();
        const request = pool.request();
        let conditions = [];

        // USER REQUEST: گەڕانی وورد تایبەت بکە بە یوزەر و ئیشی ئەمڕۆی نەک هەموو شوێن و یوزەرەکان
        const shouldFilterByUserToday = (!isManager) || (scope !== 'all');
        if (shouldFilterByUserToday) {
            conditions.push('CAST(DD as date) = CAST(GETDATE() as date)');
            const userName = (currentUser.name || currentUser.username || '').trim();
            if (userName) {
                request.input('advUser', sql.NVarChar, userName);
                conditions.push('(FF = @advUser OR GG = @advUser)');
            }
            const userPlace = (currentUser.place || '').trim();
            if (userPlace && userPlace !== '*' && userPlace !== 'هەموو') {
                request.input('advUserPlace', sql.NVarChar, userPlace);
                conditions.push('(FF = @advUserPlace OR D = @advUserPlace OR B = @advUserPlace)');
            }
        }

        if (plate) { conditions.push('A LIKE @plate'); request.input('plate', sql.NVarChar, `%${plate.trim()}%`); }
        if (chassis) { conditions.push('R LIKE @chassis'); request.input('chassis', sql.NVarChar, `%${chassis.trim()}%`); }
        if (model) { conditions.push('I LIKE @model'); request.input('model', sql.NVarChar, `%${model.trim()}%`); }
        if (color) { conditions.push('L LIKE @color'); request.input('color', sql.NVarChar, `%${color.trim()}%`); }
        if (fuel) { conditions.push('K LIKE @fuel'); request.input('fuel', sql.NVarChar, `%${fuel.trim()}%`); }
        if (cylinders) { conditions.push('O = @cylinders'); request.input('cylinders', sql.NVarChar, cylinders.trim()); }
        if (year) { conditions.push('P = @year'); request.input('year', sql.NVarChar, year.trim()); }
        if (province) { conditions.push('B LIKE @province'); request.input('province', sql.NVarChar, `%${province.trim()}%`); }
        if (type) { conditions.push('C LIKE @type'); request.input('type', sql.NVarChar, `%${type.trim()}%`); }
        if (owner) { conditions.push('G LIKE @owner'); request.input('owner', sql.NVarChar, `%${owner.trim()}%`); }

        let query = `SELECT TOP 200 id, A as plateNo, B as province, C as type, D as office, E as barad, G as owner,
                            I as model, J as category, K as fuel, L as color, M as gear, N as doors, O as cylinders,
                            P as year, Q as seats, R as chassis, T as mobile, FF as enteredBy, GG as checker, DD as date
                     FROM T1 `;
        if (conditions.length > 0) {
            query += 'WHERE ' + conditions.join(' AND ') + ' ';
        }
        query += 'ORDER BY DD DESC';

        const result = await request.query(query);
        res.json(result.recordset);
    } catch (err) {
        console.error('Advanced search error:', err);
        res.status(500).json({ error: err.message });
    }
});



// ─── SYSTEM AUTO-UPDATER & VERSION API ──────────────────────────────
app.get('/api/system/version', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    try {
        let updater;
        try { updater = require('./auto-updater'); } catch (e) { }
        if (updater && typeof updater.getLocalVersion === 'function') {
            return res.json(updater.getLocalVersion());
        }
        const vPath = path.join(__dirname, 'version.json');
        if (fs.existsSync(vPath)) {
            return res.json(JSON.parse(fs.readFileSync(vPath, 'utf8')));
        }
        res.json({ version: '1.3.0', build: 130 });
    } catch (e) {
        res.json({ version: '1.3.0', build: 130 });
    }
});

let httpServer = null;
let httpServerV6 = null;

async function restoreFileFromDatabase(relPath, destPath) {
    try {
        const pool = await getPool();
        const r = await pool.request()
            .input('fn', relPath)
            .query('SELECT content FROM Tbl_System_Updates WHERE filename = @fn');
        if (r.recordset && r.recordset.length > 0) {
            const dir = path.dirname(destPath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(destPath, r.recordset[0].content, 'utf8');
            return true;
        }
    } catch (e) {
        console.warn('⚠️ Could not restore ' + relPath + ' from database:', e.message);
    }
    return false;
}

const TRUSTED_UPDATER_HOSTS = new Set(['raw.githubusercontent.com', 'objects.githubusercontent.com']);

function downloadFileFromGitHub(relPath, destPath) {
    const cleanRel = String(relPath || '').trim().replace(/\\/g, '/');
    if (cleanRel !== 'auto-updater.js') {
        return Promise.reject(new Error('Unauthorized fallback download target'));
    }
    const rawUrl = `https://raw.githubusercontent.com/nazhadqq-ctrl/Car_register/main/${cleanRel}?t=${Date.now()}`;
    return new Promise((resolve, reject) => {
        const getUrl = (targetUrl, redirects = 0) => {
            if (redirects > 3) return reject(new Error('Too many redirects'));
            let parsed;
            try { parsed = new URL(targetUrl); } catch (e) { return reject(new Error('Invalid URL')); }
            if (parsed.protocol !== 'https:' || !TRUSTED_UPDATER_HOSTS.has(parsed.hostname.toLowerCase())) {
                return reject(new Error('Blocked untrusted redirect host'));
            }
            https.get(parsed.toString(), {
                headers: { 'User-Agent': 'TrafficCheck-Server-Fallback', 'Cache-Control': 'no-cache' }
            }, (res) => {
                if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) {
                    if (!res.headers.location) return reject(new Error('Missing redirect location'));
                    return getUrl(new URL(res.headers.location, parsed).toString(), redirects + 1);
                }
                if (res.statusCode !== 200) {
                    return reject(new Error(`HTTP ${res.statusCode}`));
                }
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    try {
                        const code = Buffer.concat(chunks).toString('utf8');
                        new vm.Script(code, { filename: cleanRel });
                        atomicWriteFileSync(destPath, code, 'utf8');
                        resolve();
                    } catch (syntaxErr) {
                        reject(syntaxErr);
                    }
                });
            }).on('error', reject);
        };
        getUrl(rawUrl);
    });
}

function restartServerProcess() {
    try {
        console.log('🔄 Closing HTTP listener to release port...');
        if (httpServer) {
            try { if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections(); } catch (e) { }
            try { if (typeof httpServer.close === 'function') httpServer.close(); } catch (e) { }
        }
        if (httpServerV6) {
            try { if (typeof httpServerV6.closeAllConnections === 'function') httpServerV6.closeAllConnections(); } catch (e) { }
            try { if (typeof httpServerV6.close === 'function') httpServerV6.close(); } catch (e) { }
        }
        setTimeout(() => {
            const { spawn } = require('child_process');
            console.log('🔄 Launching new server process cleanly in background...');
            const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
                detached: true,
                stdio: 'ignore',
                cwd: __dirname,
                windowsHide: true
            });
            child.unref();
            setTimeout(() => {
                process.exit(0);
            }, 250);
        }, 350);
    } catch (spawnErr) {
        console.error('Auto-restart spawn error:', spawnErr);
        process.exit(0);
    }
}

app.post('/api/system/check-update', requireAuth, async (req, res) => {
    try {
        const isForce = req.body && !!req.body.force;
        const currentUser = req.session?.user;
        if (isForce && currentUser && !isManagerUser(currentUser)) {
            auditLog('RBAC_DENIED_FORCE_UPDATE', { user: currentUser.username, ip: req.ip });
            return res.status(403).json({ success: false, message: 'تەنها بەڕێوەبەر دەتوانێت نوێکردنەوەی زۆرەملێ بکات' });
        }
        auditLog('SYSTEM_UPDATE_CHECK', { user: currentUser?.username || 'client_update', force: isForce, ip: req.ip });
        let updater;
        const updaterPath = path.join(__dirname, 'auto-updater.js');

        // Self-healing: if auto-updater.js is missing, restore from DB or fallback
        if (!fs.existsSync(updaterPath)) {
            console.log('⚠️ auto-updater.js not found locally. Restoring from database...');
            const restored = await restoreFileFromDatabase('auto-updater.js', updaterPath);
            if (!restored) {
                try {
                    await downloadFileFromGitHub('auto-updater.js', updaterPath);
                } catch (dlErr) {
                    console.error('❌ Failed to download auto-updater.js:', dlErr);
                    return res.status(500).json({
                        success: false,
                        error: 'فایلی auto-updater بەردەست نییە: ' + dlErr.message
                    });
                }
            }
        }

        try {
            delete require.cache[require.resolve('./auto-updater')];
            updater = require('./auto-updater');
        } catch (e) {
            console.error('Require auto-updater error:', e);
            return res.status(500).json({ success: false, error: 'فایلی auto-updater بەردەست نییە: ' + e.message });
        }

        const result = await updater.checkForUpdates(isForce);
        res.json(result);

        if (result.success && result.hasUpdate) {
            console.log('✅ Update applied successfully. Relaunching server process...');
            setTimeout(() => {
                restartServerProcess();
            }, 2000);
        }
    } catch (err) {
        console.error('Check update error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── WORKING HOURS STATUS API (INTERNET TIME + Tbl_WorkHours) ──────────
app.get('/api/system/work-hours', async (req, res) => {
    try {
        const status = await evaluateWorkHoursStatus();
        const isManager = Boolean(req.session && req.session.user && isManagerUser(req.session.user));
        if (isManager) {
            return res.json({
                success: true,
                ...status,
                isLocked: false,
                actualIsLocked: status.isLocked,
                managerBypass: true
            });
        }
        res.json({ success: true, ...status, managerBypass: false });
    } catch (err) {
        console.error('Work hours endpoint error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── INTERNET TODAY DATE (Asia/Baghdad) ──────────────────────────────────
app.get('/api/internet-date', async (req, res) => {
    try {
        const { date, source } = await getEffectiveInternetNow();
        const parts = getBaghdadTimeParts(date);
        return res.json({ success: true, date: parts.dateStr, time: parts.timeStr, source });
    } catch (_) {
        const parts = getBaghdadTimeParts(new Date());
        return res.json({ success: true, date: parts.dateStr, time: parts.timeStr, source: 'local-fallback' });
    }
});

// ─── START SERVER (LOOPBACK-BOUND IPv4 + IPv6 FOR ZERO-DELAY LOCALHOST) ──
let listenRetries = 0;
function startListening() {
    httpServer = app.listen(PORT, HOST, () => {
        console.log(`🛡️ TrafficCheck Secure Server running on http://${HOST}:${PORT}`);
        if (HOST === '127.0.0.1') {
            try {
                httpServerV6 = http.createServer(app);
                httpServerV6.on('error', () => { }); // Ignore if IPv6 loopback unavailable
                httpServerV6.listen(PORT, '::1');
            } catch (e) { }
        }

        // Sync internet time on startup and every 3 minutes
        syncInternetTime(true).catch(() => { });
        setInterval(() => { syncInternetTime(true).catch(() => { }); }, 3 * 60 * 1000);

        // Silent check for updates 7 seconds after startup
        setTimeout(async () => {
            try {
                const updaterPath = path.join(__dirname, 'auto-updater.js');
                if (!fs.existsSync(updaterPath)) {
                    await restoreFileFromDatabase('auto-updater.js', updaterPath);
                }
                const updater = require('./auto-updater');
                const chk = await updater.checkForUpdates(false);
                if (chk && chk.success && chk.hasUpdate) {
                    console.log('🌟 [Auto-Update] New update detected on startup. Restarting server...');
                    restartServerProcess();
                }
            } catch (e) {
                // Silently ignore startup network issues
            }
        }, 7000);

        // Periodic check every 30 minutes
        setInterval(async () => {
            try {
                const updaterPath = path.join(__dirname, 'auto-updater.js');
                if (!fs.existsSync(updaterPath)) {
                    await restoreFileFromDatabase('auto-updater.js', updaterPath);
                }
                delete require.cache[require.resolve('./auto-updater')];
                const updater = require('./auto-updater');
                const chk = await updater.checkForUpdates(false);
                if (chk && chk.success && chk.hasUpdate) {
                    console.log('🌟 [Auto-Update] Periodic update applied. Restarting server...');
                    restartServerProcess();
                }
            } catch (e) { }

        }, 30 * 60 * 1000);
    });

    httpServer.on('error', (err) => {
        if (err && err.code === 'EADDRINUSE' && listenRetries < 12) {
            listenRetries++;
            console.warn(`⚠️ Port ${PORT} busy during restart, retrying (${listenRetries}/12)...`);
            setTimeout(startListening, 400);
        } else {
            console.error('❌ Server listen error:', err);
            process.exit(1);
        }
    });
}
startListening();


