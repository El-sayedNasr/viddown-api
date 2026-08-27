const express      = require('express');
const cors         = require('cors');
const { execFile } = require('child_process');
const https        = require('https');
const http         = require('http');
const { URL }      = require('url');
const fs           = require('fs');
const path         = require('path');
const os           = require('os');

const app  = express();
const PORT = process.env.PORT || 3000;
app.use(cors({ origin:'*' }));
app.use(express.json());

const MAX_REDIRECTS = 5;

function logError(scope, err) {
  const msg = err && err.message ? err.message : String(err);
  console.error(`[${scope}]`, msg);
}

// Aborts a response that already started streaming, so the client sees a
// truncated transfer instead of hanging forever.
function failResponse(res, status, code) {
  if (res.headersSent) return res.destroy();
  res.status(status).json({ error: code });
}

// ── Cookies ───────────────────────────────────────
const COOKIES_FILE = path.join(os.tmpdir(), 'yt_cookies.txt');
if (process.env.YT_COOKIES) {
  try { fs.writeFileSync(COOKIES_FILE, process.env.YT_COOKIES, 'utf8'); console.log('✅ cookies loaded'); }
  catch(e) { logError('cookies', e); }
}
const cookiesArgs = () => {
  try { return fs.existsSync(COOKIES_FILE) ? ['--cookies', COOKIES_FILE] : []; }
  catch(e) { logError('cookies', e); return []; }
};

// ── Find yt-dlp ───────────────────────────────────
function getYtDlp() {
  for (const c of ['yt-dlp','/usr/bin/yt-dlp','/usr/local/bin/yt-dlp']) {
    try { if (fs.existsSync(c)) return c; }
    catch(e) { logError('getYtDlp', e); }
  }
  return 'yt-dlp';
}

app.get('/', (_, res) => res.json({ ok:true, service:'VidDown v10' }));

// ── Info ──────────────────────────────────────────
app.get('/info', async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).json({ error:'url required' });
  try {
    const d = await fetchJSON('https://noembed.com/embed?url=' + encodeURIComponent(url));
    res.json({ title:d.title||'', author:d.author_name||'', thumbnail:d.thumbnail_url||'' });
  } catch(e) {
    logError('info', e);
    res.status(502).json({ error:'info_unavailable' });
  }
});

// ════════════════════════════════════════════════
//  YOUTUBE
// ════════════════════════════════════════════════
// صيغ الصوت المدعومة
const AUDIO_FORMATS = ['mp3','m4a','ogg','flac','wav','aiff','opus'];

app.get('/youtube', async (req, res) => {
  const { url, quality='720', format='mp4' } = req.query;
  if (!url) return res.status(400).json({ error:'url required' });

  const vid = extractYTId(url);
  if (!vid)  return res.status(400).json({ error:'invalid url' });

  const ytUrl   = `https://www.youtube.com/watch?v=${vid}`;
  const ts      = Date.now();
  const tmpBase = path.join(os.tmpdir(), `yt_${vid}_${ts}`);
  const bin     = getYtDlp();
  const isAudio = AUDIO_FORMATS.includes(format);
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
    const aq = ['320','256','192','128','96','64'].includes(quality)
      ? (quality === '320' ? '0' : quality + 'K')
      : '0';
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
    logError('YT', e);
    cleanTmp(tmpBase);
    failResponse(res, 503, e.message);
  }
});

// ════════════════════════════════════════════════
//  TIKTOK
// ════════════════════════════════════════════════
app.get('/tiktok', async (req, res) => {
  const { url, format='mp4' } = req.query;
  if (!url) return res.status(400).json({ error:'url required' });
  const fname = `tt_${Date.now()}.${format}`;
  try {
    const su = await getTikWMStream(url, format) || await tryCobalt(url,'1080',format);
    if (!su) return res.status(503).json({ error:'no_stream_found' });
    proxyStream(su, fname, format, res);
  } catch(e) {
    logError('tiktok', e);
    failResponse(res, 503, e.message);
  }
});

// ════════════════════════════════════════════════
//  runYtDlp
// ════════════════════════════════════════════════
function runYtDlp(bin, args, tmpBase, ext) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };

    const timer = setTimeout(() => {
      // Kill the child so a hung yt-dlp does not outlive the request.
      try { child.kill('SIGKILL'); } catch(e) { logError('runYtDlp kill', e); }
      finish(reject, new Error('yt_dlp_timeout'));
    }, 120000);

    const child = execFile(bin, args, { maxBuffer: 20*1024*1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr||err.message||'').trim();
        console.error('[yt-dlp]', msg.slice(0,300));
        if (err.code === 'ENOENT') return finish(reject, new Error('yt_dlp_not_installed'));
        return finish(reject, new Error('yt_dlp_failed: ' + msg.slice(0,150)));
      }
      // MP4: اسم ثابت
      if (ext === 'mp4') {
        const f = tmpBase + '.mp4';
        if (fs.existsSync(f)) return finish(resolve, f);
      }
      // صوت: ابحث بالـ prefix
      const dir = path.dirname(tmpBase), prefix = path.basename(tmpBase);
      let files;
      try {
        files = fs.readdirSync(dir)
          .filter(f => f.startsWith(prefix))
          .map(f => path.join(dir, f))
          .filter(f => fs.existsSync(f));
      } catch(e) {
        logError('runYtDlp readdir', e);
        return finish(reject, new Error('output_dir_unreadable'));
      }
      const exact = files.find(f => f.endsWith('.' + ext));
      if (exact) return finish(resolve, exact);
      if (files.length) return finish(resolve, files[0]);
      finish(reject, new Error('output_file_not_found'));
    });

    child.on('error', (e) => {
      logError('runYtDlp spawn', e);
      finish(reject, new Error(e.code === 'ENOENT' ? 'yt_dlp_not_installed' : 'yt_dlp_spawn_failed'));
    });
  });
}

// ════════════════════════════════════════════════
//  streamFile
// ════════════════════════════════════════════════
function streamFile(filePath, fname, format, res) {
  const mimes = {
    mp3:'audio/mpeg', m4a:'audio/mp4', ogg:'audio/ogg',
    flac:'audio/flac', wav:'audio/wav', aiff:'audio/aiff',
    opus:'audio/opus', mp4:'video/mp4'
  };
  const mime = mimes[format] || 'application/octet-stream';
  const unlink = () => { try { fs.unlinkSync(filePath); } catch(e) { if (e.code !== 'ENOENT') logError('streamFile unlink', e); } };

  let stat;
  try { stat = fs.statSync(filePath); }
  catch(e) { logError('streamFile stat', e); unlink(); return failResponse(res, 500, 'output_file_unreadable'); }

  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
  res.setHeader('Content-Length', stat.size);
  res.setHeader('Access-Control-Allow-Origin', '*');
  const s = fs.createReadStream(filePath);
  s.pipe(res);
  s.on('close', unlink);
  s.on('error', (e) => {
    logError('streamFile read', e);
    unlink();
    failResponse(res, 500, 'stream_failed');
  });
  res.on('close', () => s.destroy());
}

function cleanTmp(tmpBase) {
  try {
    const dir=path.dirname(tmpBase), pre=path.basename(tmpBase);
    fs.readdirSync(dir).filter(f=>f.startsWith(pre))
      .forEach(f=>{
        try { fs.unlinkSync(path.join(dir,f)); }
        catch(e) { if (e.code !== 'ENOENT') logError('cleanTmp unlink', e); }
      });
  } catch(e) { logError('cleanTmp', e); }
}

function proxyStream(url, filename, format, res, redirects=0) {
  const mimes = { mp3:'audio/mpeg', m4a:'audio/mp4', ogg:'audio/ogg', flac:'audio/flac', wav:'audio/wav', mp4:'video/mp4' };
  const mime = mimes[format] || 'video/mp4';
  let parsed;
  try { parsed=new URL(url); }
  catch(e) { logError('proxyStream url', e); return failResponse(res, 400, 'invalid_stream_url'); }
  if (parsed.protocol!=='https:' && parsed.protocol!=='http:')
    return failResponse(res, 400, 'unsupported_protocol');
  const lib = parsed.protocol==='https:' ? https : http;
  const upReq = lib.get({
    hostname:parsed.hostname, port:parsed.port||(parsed.protocol==='https:'?443:80),
    path:parsed.pathname+parsed.search, headers:{'User-Agent':'Mozilla/5.0','Accept':'*/*'}
  }, (up) => {
    if (up.statusCode>=300&&up.statusCode<400&&up.headers.location) {
      up.resume();
      if (redirects >= MAX_REDIRECTS) {
        logError('proxyStream', new Error('too_many_redirects for ' + url));
        return failResponse(res, 502, 'too_many_redirects');
      }
      const loc = new URL(up.headers.location, url).toString();
      return proxyStream(loc, filename, format, res, redirects+1);
    }
    // An upstream error page must not be piped through as if it were media.
    if (up.statusCode >= 400) {
      up.resume();
      logError('proxyStream', new Error(`upstream_status_${up.statusCode} for ${url}`));
      return failResponse(res, 502, `upstream_status_${up.statusCode}`);
    }
    if (!res.headersSent) {
      res.setHeader('Content-Type',mime);
      res.setHeader('Content-Disposition',`attachment; filename="${filename}"`);
      res.setHeader('Access-Control-Allow-Origin','*');
      if (up.headers['content-length']) res.setHeader('Content-Length',up.headers['content-length']);
    }
    up.pipe(res);
    up.on('error', (e) => { logError('proxyStream upstream', e); failResponse(res, 502, 'upstream_stream_failed'); });
    res.on('close', () => up.destroy());
  });
  upReq.on('error', (e) => { logError('proxyStream request', e); failResponse(res, 502, 'upstream_unreachable'); });
}

async function getTikWMStream(videoUrl, format) {
  try {
    const data = await fetchJSON('https://www.tikwm.com/api/', {
      method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:'url='+encodeURIComponent(videoUrl)+'&hd=1',
    }, 12000);
    if (!data||data.code!==0||!data.data) {
      logError('tikwm', new Error('unexpected response: ' + JSON.stringify(data).slice(0,150)));
      return null;
    }
    return format==='mp3'?(data.data.music||null):(data.data.hdplay||data.data.play||null);
  } catch(e) { logError('tikwm', e); return null; }
}

async function tryCobalt(url, quality, format) {
  for (const base of ['https://api.cobalt.tools/','https://co.wuk.sh/']) {
    try {
      const data = await fetchJSON(base, {
        method:'POST', headers:{'Accept':'application/json','Content-Type':'application/json'},
        body:JSON.stringify({url,videoQuality:String(quality),audioFormat:'mp3',
          filenameStyle:'basic',downloadMode:format==='mp3'?'audio':'auto',tiktokH265:false}),
      }, 9000);
      if (!data||data.status==='error') {
        logError('cobalt', new Error(`${base} returned ${JSON.stringify(data).slice(0,150)}`));
        continue;
      }
      if (data.status==='redirect'||data.status==='tunnel') return data.url;
      if (data.status==='picker'&&data.picker?.length)
        return (data.picker.find(p=>p.type==='video')||data.picker[0])?.url||null;
      logError('cobalt', new Error(`${base} unhandled status ${data.status}`));
    } catch(e) { logError('cobalt', e); continue; }
  }
  return null;
}

function fetchJSON(url, opts={}, timeout=12000, redirects=0) {
  return new Promise((resolve,reject) => {
    const {method='GET',headers={},body}=opts;
    let parsed; try{parsed=new URL(url);}catch(e){return reject(e);}
    if (parsed.protocol!=='https:' && parsed.protocol!=='http:')
      return reject(new Error('unsupported_protocol'));
    const lib=parsed.protocol==='https:'?https:http;
    let settled=false;
    const finish=(fn,value)=>{ if(settled) return; settled=true; clearTimeout(timer); fn(value); };
    const timer=setTimeout(()=>{
      try { req.destroy(); } catch(e) { logError('fetchJSON destroy', e); }
      finish(reject,new Error('timeout'));
    },timeout);
    const req=lib.request({
      hostname:parsed.hostname, port:parsed.port||(parsed.protocol==='https:'?443:80),
      path:parsed.pathname+parsed.search, method,
      headers:{'User-Agent':'VidDown/10.0','Accept':'application/json',...headers},
    },(res)=>{
      if ([301,302,303,307,308].includes(res.statusCode)&&res.headers.location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) return finish(reject,new Error('too_many_redirects'));
        const loc=new URL(res.headers.location, url).toString();
        clearTimeout(timer);
        settled=true;
        fetchJSON(loc,opts,timeout,redirects+1).then(resolve).catch(reject);
        return;
      }
      let raw=''; res.setEncoding('utf8');
      res.on('data',c=>raw+=c);
      res.on('error',e=>finish(reject,e));
      res.on('end',()=>{
        // A non-2xx body is a failure even when it happens to be valid JSON.
        if (res.statusCode<200||res.statusCode>=300)
          return finish(reject,new Error(`http_${res.statusCode}: ${raw.slice(0,150)}`));
        try{ finish(resolve,JSON.parse(raw)); }
        catch(_){ finish(reject,new Error('bad_json: ' + raw.slice(0,150))); }
      });
    });
    req.on('error',e=>finish(reject,e));
    if(body) req.write(body);
    req.end();
  });
}

function extractYTId(url) {
  try {
    const u=new URL(url);
    if (u.hostname.includes('youtu.be')) return u.pathname.slice(1).split(/[?&]/)[0];
    if (u.pathname.includes('/shorts/'))  return u.pathname.split('/shorts/')[1].split(/[/?]/)[0];
    const v=u.searchParams.get('v');
    if (v) return v;
  } catch(_) {
    // not a parsable URL: fall through to the regex form below
  }
  const m=url.match(/(?:v=|youtu\.be\/|shorts\/)([\w-]{11})/);
  return m?m[1]:'';
}

app.use((req, res) => res.status(404).json({ error:'not_found' }));

// Express only routes synchronous/next()-ed errors here; without it they turn
// into an empty 500 with no log line.
app.use((err, req, res, _next) => {
  logError('unhandled request error', err);
  failResponse(res, 500, 'internal_error');
});

process.on('unhandledRejection', (reason) => logError('unhandledRejection', reason));
process.on('uncaughtException', (err) => {
  logError('uncaughtException', err);
  process.exit(1);
});

app.listen(PORT, ()=>console.log(`✅ VidDown v10 on port ${PORT}`));
