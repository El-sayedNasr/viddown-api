const express      = require('express');
const cors         = require('cors');
const { execFile } = require('child_process');
const https        = require('https');
const http         = require('http');
const { URL }      = require('url');
const crypto       = require('crypto');
const fs           = require('fs');
const path         = require('path');
const os           = require('os');
const dns          = require('dns');
const net          = require('net');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── CORS ──────────────────────────────────────────
// ALLOWED_ORIGINS: comma separated list of allowed origins, or '*'.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*')
  .split(',').map(o => o.trim()).filter(Boolean);
const ALLOW_ANY_ORIGIN = ALLOWED_ORIGINS.includes('*');
if (ALLOW_ANY_ORIGIN) console.warn('⚠️  CORS open to any origin, set ALLOWED_ORIGINS to restrict');
app.use(cors({
  origin: ALLOW_ANY_ORIGIN ? '*' : ALLOWED_ORIGINS,
  methods: ['GET'],
}));
app.use(express.json({ limit: '16kb' }));

// ── Auth ──────────────────────────────────────────
// When API_KEY is set, every download endpoint requires it.
const API_KEY = process.env.API_KEY || '';
if (!API_KEY) console.warn('⚠️  API_KEY unset, download endpoints are unauthenticated');
function requireApiKey(req, res, next) {
  if (!API_KEY) return next();
  const provided = req.get('x-api-key') || (req.get('authorization') || '').replace(/^Bearer /i, '');
  const expected = Buffer.from(API_KEY);
  const got      = Buffer.from(provided || '');
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected))
    return res.status(401).json({ error:'unauthorized' });
  next();
}

// ── Rate limit ────────────────────────────────────
const RATE_LIMIT_MAX    = Number(process.env.RATE_LIMIT_MAX || 30);
const RATE_LIMIT_WINDOW = 60_000;
const hits = new Map();
function rateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip || 'unknown';
  const entry = hits.get(key);
  if (!entry || now > entry.reset) hits.set(key, { count:1, reset: now + RATE_LIMIT_WINDOW });
  else if (++entry.count > RATE_LIMIT_MAX) return res.status(429).json({ error:'rate_limited' });
  if (hits.size > 10_000) for (const [k,v] of hits) if (now > v.reset) hits.delete(k);
  next();
}

// ── Cookies ───────────────────────────────────────
const COOKIES_FILE = path.join(os.tmpdir(), 'yt_cookies.txt');
if (process.env.YT_COOKIES) {
  try {
    fs.writeFileSync(COOKIES_FILE, process.env.YT_COOKIES, { encoding:'utf8', mode:0o600 });
    fs.chmodSync(COOKIES_FILE, 0o600);
    console.log('✅ cookies loaded');
  }
  catch(e) { console.error('cookies error:', e.message); }
}
const cookiesArgs = () => fs.existsSync(COOKIES_FILE) ? ['--cookies', COOKIES_FILE] : [];

// ── Find yt-dlp ───────────────────────────────────
function getYtDlp() {
  for (const c of ['yt-dlp','/usr/bin/yt-dlp','/usr/local/bin/yt-dlp']) {
    try { if (fs.existsSync(c)) return c; } catch(_) {}
  }
  return 'yt-dlp';
}

app.get('/', (_, res) => res.json({ ok:true, service:'VidDown v10' }));

// ── Info ──────────────────────────────────────────
app.get('/info', rateLimit, async (req, res) => {
  const url = typeof req.query.url === 'string' ? req.query.url : '';
  if (!url || !isHttpUrl(url)) return res.json({ title:'', author:'', thumbnail:'' });
  try {
    const d = await fetchJSON('https://noembed.com/embed?url=' + encodeURIComponent(url));
    res.json({ title:d.title||'', author:d.author_name||'', thumbnail:d.thumbnail_url||'' });
  } catch(_) { res.json({ title:'', author:'', thumbnail:'' }); }
});

// ════════════════════════════════════════════════
//  YOUTUBE
// ════════════════════════════════════════════════
// صيغ الصوت المدعومة
const AUDIO_FORMATS = ['mp3','m4a','ogg','flac','wav','aiff','opus'];
const VIDEO_FORMATS = ['mp4'];
const VIDEO_QUALITIES = ['144','240','360','480','720','1080','1440','2160'];
const AUDIO_QUALITIES = ['320','256','192','128','96','64'];

app.get('/youtube', requireApiKey, rateLimit, async (req, res) => {
  const url     = typeof req.query.url === 'string' ? req.query.url : '';
  const quality = typeof req.query.quality === 'string' ? req.query.quality : '720';
  const format  = typeof req.query.format  === 'string' ? req.query.format  : 'mp4';
  if (!url) return res.status(400).json({ error:'url required' });
  if (![...AUDIO_FORMATS, ...VIDEO_FORMATS].includes(format))
    return res.status(400).json({ error:'unsupported format' });

  const isAudioReq = AUDIO_FORMATS.includes(format);
  if (!(isAudioReq ? AUDIO_QUALITIES : VIDEO_QUALITIES).includes(quality))
    return res.status(400).json({ error:'unsupported quality' });

  const vid = extractYTId(url);
  if (!/^[\w-]{11}$/.test(vid)) return res.status(400).json({ error:'invalid url' });

  const ytUrl   = `https://www.youtube.com/watch?v=${vid}`;
  const ts      = Date.now();
  const tmpBase = path.join(os.tmpdir(), `yt_${vid}_${ts}`);
  const bin     = getYtDlp();
  const isAudio = isAudioReq;
  const fname   = `yt_${vid}_${quality}.${format}`;

  const common = [
    '--no-playlist','--no-warnings','--no-part',
    '--retries','3','--socket-timeout','30',
    '--user-agent','Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0',
    '--extractor-args','youtube:player_client=tv,ios',
    '--add-header','Accept-Language:en-US,en;q=0.9',
    ...cookiesArgs(),
  ];

  let args;

  if (isAudio) {
    // ── صوت: -x بدون --merge-output-format ────────
    const aq = quality === '320' ? '0' : quality + 'K';
    args = [
      ...common,
      '-f', 'bestaudio/best',
      '-x',
      '--audio-format', format,
      '--audio-quality', aq,
      '-o', tmpBase + '.%(ext)s',
      ytUrl
    ];
  } else {
    // ── فيديو MP4 ──────────────────────────────────
    args = [
      ...common,
      '-f', `bestvideo[height<=${quality}][ext=mp4]+bestaudio[ext=m4a]/best[height<=${quality}][ext=mp4]/best[height<=${quality}]/best`,
      '--merge-output-format', 'mp4',
      '-o', tmpBase + '.mp4',
      ytUrl
    ];
  }

  console.log(`[YT] vid=${vid} fmt=${format} q=${quality} audio=${isAudio}`);

  try {
    const outFile = await runYtDlp(bin, args, tmpBase, isAudio ? format : 'mp4');
    streamFile(outFile, fname, format, res);
  } catch(e) {
    console.error('[YT error]', e.message);
    cleanTmp(tmpBase);
    if (!res.headersSent) res.status(503).json({ error:'download_failed' });
  }
});

// ════════════════════════════════════════════════
//  TIKTOK
// ════════════════════════════════════════════════
const TIKTOK_HOSTS = ['tiktok.com','vm.tiktok.com','vt.tiktok.com','m.tiktok.com','www.tiktok.com'];

app.get('/tiktok', requireApiKey, rateLimit, async (req, res) => {
  const url    = typeof req.query.url === 'string' ? req.query.url : '';
  const format = typeof req.query.format === 'string' ? req.query.format : 'mp4';
  if (!url) return res.status(400).json({ error:'url required' });
  if (!['mp4','mp3'].includes(format)) return res.status(400).json({ error:'unsupported format' });
  if (!isHostAllowed(url, TIKTOK_HOSTS)) return res.status(400).json({ error:'invalid url' });

  const fname = `tt_${Date.now()}.${format}`;
  try {
    const su = await getTikWMStream(url, format) || await tryCobalt(url,'1080',format);
    if (!su) return res.status(503).json({ error:'no_stream_found' });
    proxyStream(su, fname, format, res);
  } catch(e) {
    console.error('[TT error]', e.message);
    if (!res.headersSent) res.status(503).json({ error:'download_failed' });
  }
});

// ── URL / SSRF helpers ────────────────────────────
function isHttpUrl(raw) {
  try { const u = new URL(raw); return u.protocol === 'http:' || u.protocol === 'https:'; }
  catch(_) { return false; }
}

function isHostAllowed(raw, hosts) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return hosts.some(a => h === a || h.endsWith('.' + a));
  } catch(_) { return false; }
}

function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a,b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
           (a === 169 && b === 254) ||
           (a === 172 && b >= 16 && b <= 31) ||
           (a === 192 && b === 168) ||
           (a === 100 && b >= 64 && b <= 127);
  }
  const v6 = ip.toLowerCase().replace(/^\[|\]$/g,'');
  if (v6 === '::' || v6 === '::1') return true;
  if (v6.startsWith('fe80') || v6.startsWith('fc') || v6.startsWith('fd')) return true;
  const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  return mapped ? isPrivateAddress(mapped[1]) : false;
}

// Resolves the hostname and rejects addresses inside private/link-local ranges,
// so upstream responses cannot point the proxy at internal services.
async function resolvePublicAddress(hostname) {
  const host = hostname.replace(/^\[|\]$/g,'');
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new Error('blocked_address');
    return host;
  }
  const { address } = await dns.promises.lookup(host);
  if (isPrivateAddress(address)) throw new Error('blocked_address');
  return address;
}

// ════════════════════════════════════════════════
//  runYtDlp
// ════════════════════════════════════════════════
function runYtDlp(bin, args, tmpBase, ext) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('yt_dlp_timeout')), 120000);
    execFile(bin, args, { maxBuffer: 20*1024*1024 }, (err, stdout, stderr) => {
      clearTimeout(timer);
      if (err) {
        const msg = (stderr||err.message||'').trim();
        console.error('[yt-dlp]', msg.slice(0,300));
        return reject(new Error('yt_dlp_failed: ' + msg.slice(0,150)));
      }
      // MP4: اسم ثابت
      if (ext === 'mp4') {
        const f = tmpBase + '.mp4';
        if (fs.existsSync(f)) return resolve(f);
      }
      // صوت: ابحث بالـ prefix
      const dir = path.dirname(tmpBase), prefix = path.basename(tmpBase);
      try {
        const files = fs.readdirSync(dir)
          .filter(f => f.startsWith(prefix))
          .map(f => path.join(dir, f))
          .filter(f => fs.existsSync(f));
        const exact = files.find(f => f.endsWith('.' + ext));
        if (exact) return resolve(exact);
        if (files.length) return resolve(files[0]);
      } catch(_) {}
      reject(new Error('output_file_not_found'));
    });
  });
}

// ════════════════════════════════════════════════
//  streamFile
// ════════════════════════════════════════════════
function safeFilename(name) {
  return path.basename(String(name)).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128) || 'download';
}

function streamFile(filePath, fname, format, res) {
  const mimes = {
    mp3:'audio/mpeg', m4a:'audio/mp4', ogg:'audio/ogg',
    flac:'audio/flac', wav:'audio/wav', aiff:'audio/aiff',
    opus:'audio/opus', mp4:'video/mp4'
  };
  const mime = mimes[format] || 'application/octet-stream';
  const stat = fs.statSync(filePath);
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `attachment; filename="${safeFilename(fname)}"`);
  res.setHeader('Content-Length', stat.size);
  const s = fs.createReadStream(filePath);
  s.pipe(res);
  s.on('close', () => { try { fs.unlinkSync(filePath); } catch(_) {} });
  s.on('error', () => { try { fs.unlinkSync(filePath); } catch(_) {} });
}

function cleanTmp(tmpBase) {
  try {
    const dir=path.dirname(tmpBase), pre=path.basename(tmpBase);
    fs.readdirSync(dir).filter(f=>f.startsWith(pre))
      .forEach(f=>{ try{fs.unlinkSync(path.join(dir,f));}catch(_){} });
  } catch(_) {}
}

async function proxyStream(url, filename, format, res, redirects=0) {
  const mimes = { mp3:'audio/mpeg', m4a:'audio/mp4', ogg:'audio/ogg', flac:'audio/flac', wav:'audio/wav', mp4:'video/mp4' };
  const mime = mimes[format] || 'video/mp4';
  if (redirects > 5) { if (!res.headersSent) res.status(502).end(); return; }
  if (!isHttpUrl(url)) { if (!res.headersSent) res.status(400).end(); return; }
  const parsed = new URL(url);

  try { await resolvePublicAddress(parsed.hostname); }
  catch(_) { if (!res.headersSent) res.status(400).json({ error:'blocked_upstream' }); return; }

  const lib = parsed.protocol==='https:' ? https : http;
  lib.get({
    hostname:parsed.hostname, port:parsed.port||(parsed.protocol==='https:'?443:80),
    path:parsed.pathname+parsed.search, headers:{'User-Agent':'Mozilla/5.0','Accept':'*/*'}
  }, (up) => {
    if (up.statusCode>=300&&up.statusCode<400&&up.headers.location) {
      up.resume();
      const next = new URL(up.headers.location, parsed).toString();
      return proxyStream(next,filename,format,res,redirects+1);
    }
    if (!res.headersSent) {
      res.setHeader('Content-Type',mime);
      res.setHeader('Content-Disposition',`attachment; filename="${safeFilename(filename)}"`);
      if (up.headers['content-length']) res.setHeader('Content-Length',up.headers['content-length']);
    }
    up.pipe(res);
  }).on('error',()=>{ if(!res.headersSent) res.status(500).end(); });
}

async function getTikWMStream(videoUrl, format) {
  try {
    const data = await fetchJSON('https://www.tikwm.com/api/', {
      method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:'url='+encodeURIComponent(videoUrl)+'&hd=1',
    }, 12000);
    if (!data||data.code!==0||!data.data) return null;
    return format==='mp3'?(data.data.music||null):(data.data.hdplay||data.data.play||null);
  } catch(_) { return null; }
}

async function tryCobalt(url, quality, format) {
  for (const base of ['https://api.cobalt.tools/','https://co.wuk.sh/']) {
    try {
      const data = await fetchJSON(base, {
        method:'POST', headers:{'Accept':'application/json','Content-Type':'application/json'},
        body:JSON.stringify({url,videoQuality:String(quality),audioFormat:'mp3',
          filenameStyle:'basic',downloadMode:format==='mp3'?'audio':'auto',tiktokH265:false}),
      }, 9000);
      if (!data||data.status==='error') continue;
      if (data.status==='redirect'||data.status==='tunnel') return data.url;
      if (data.status==='picker'&&data.picker?.length)
        return (data.picker.find(p=>p.type==='video')||data.picker[0])?.url||null;
    } catch(_) { continue; }
  }
  return null;
}

function fetchJSON(url, opts={}, timeout=12000, redirects=0) {
  return new Promise((resolve,reject) => {
    const {method='GET',headers={},body}=opts;
    if (redirects > 5) return reject(new Error('too_many_redirects'));
    if (!isHttpUrl(url)) return reject(new Error('bad_url'));
    const parsed=new URL(url);
    const lib=parsed.protocol==='https:'?https:http;
    const timer=setTimeout(()=>reject(new Error('timeout')),timeout);
    const req=lib.request({
      hostname:parsed.hostname, port:parsed.port||(parsed.protocol==='https:'?443:80),
      path:parsed.pathname+parsed.search, method,
      headers:{'User-Agent':'VidDown/10.0','Accept':'application/json',...headers},
    },(res)=>{
      if ([301,302,303,307,308].includes(res.statusCode)&&res.headers.location) {
        clearTimeout(timer);
        res.resume();
        fetchJSON(new URL(res.headers.location,parsed).toString(),opts,timeout,redirects+1).then(resolve).catch(reject);
        return;
      }
      let raw=''; res.setEncoding('utf8');
      res.on('data',c=>{
        raw+=c;
        if (raw.length > 1_000_000) { res.destroy(); clearTimeout(timer); reject(new Error('response_too_large')); }
      });
      res.on('end',()=>{clearTimeout(timer);try{resolve(JSON.parse(raw));}catch(_){reject(new Error('bad_json'));}});
    });
    req.on('error',e=>{clearTimeout(timer);reject(e);});
    if(body) req.write(body);
    req.end();
  });
}

function extractYTId(url) {
  try {
    const u=new URL(url);
    if (u.hostname.includes('youtu.be')) return u.pathname.slice(1).split(/[?&]/)[0];
    if (u.pathname.includes('/shorts/'))  return u.pathname.split('/shorts/')[1].split(/[/?]/)[0];
    return u.searchParams.get('v')||'';
  } catch(_) {}
  const m=url.match(/(?:v=|youtu\.be\/|shorts\/)([\w-]{11})/);
  return m?m[1]:'';
}

app.listen(PORT, ()=>console.log(`✅ VidDown v10 on port ${PORT}`));
