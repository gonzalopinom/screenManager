const express = require('express');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const multer = require('multer');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PIN = process.env.ADMIN_PIN || '1234';

const MEDIA_DIR = path.join(__dirname, 'media');
const PLAYLIST_PATH = path.join(__dirname, 'playlist.json');

// -------------------- Middlewares base --------------------
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

// Estáticos de medios
app.use('/media', express.static(MEDIA_DIR, {
  etag: false,
  lastModified: true,
  cacheControl: false,
}));

// -------------------- Utilitarios / bootstrap --------------------
async function ensureBaseFiles() {
  try { await fsp.mkdir(MEDIA_DIR, { recursive: true }); } catch {}
  try { await fsp.access(PLAYLIST_PATH); }
  catch {
    const seed = {
      defaults: { duration: 8000, transitionMs: 400 },
      slides: [
        { type: 'text', content: '<strong>Bienvenid@s</strong><br>Digital Signage Dark', duration: 4000 },
        { type: 'image', src: '/media/slide1.jpg', fit: 'cover', duration: 8000, alt: 'Slide 1' },
        { type: 'video', src: '/media/demo.mp4', fit: 'cover', duration: 'auto', muted: true }
      ]
    };
    await fsp.writeFile(PLAYLIST_PATH, JSON.stringify(seed, null, 2), 'utf8');
  }
}

function requirePin(req, res, next) {
  const pin = req.headers['x-admin-pin'] || req.query.pin;
  if (pin === ADMIN_PIN) return next();
  res.status(401).json({ error: 'PIN inválido' });
}

// -------------------- SSE: recarga de players al guardar --------------------
const sseClients = new Set();
function broadcastSSE(event, dataObj = {}) {
  const payload = `event: ${event}\n` + `data: ${JSON.stringify(dataObj)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch {}
  }
}
app.get('/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  sseClients.add(res);
  const hb = setInterval(() => { try { res.write('event: ping\ndata: {}\n\n'); } catch {} }, 25000);
  req.on('close', () => { clearInterval(hb); sseClients.delete(res); });
  res.write('event: hello\ndata: {"ok":true}\n\n');
});

// -------------------- Player --------------------
app.get('/playlist.json', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(PLAYLIST_PATH);
});

app.get('/', (req, res) => {
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="color-scheme" content="dark" />
<title>Digital Signage (Dark)</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0;
    background: #0b0f14;
    color: #e5e7eb;
    font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, "Helvetica Neue", Arial, "Noto Sans", "Liberation Sans", sans-serif;
    cursor: none;
    overflow: hidden;
  }
  #stage { position: fixed; inset: 0; display: grid; place-items: center; overflow: hidden; background: #0b0f14; }
  .slide { width: 100vw; height: 100vh; }
  img, video, iframe { width: 100%; height: 100%; object-fit: contain; }
  .text-slide { display:grid; place-items:center; width:100%; height:100%; text-align:center; line-height:1.1; padding:5vw; font-size:6vw; font-weight:700; color:#e5e7eb; background:#0b0f14; }

  /* Overlay para desbloquear audio */
  .audio-overlay {
    position: fixed; inset: 0;
    display: grid; place-items: center;
    background: rgba(0,0,0,.55);
    color: #e5e7eb; font-weight: 600; font-size: min(5vw, 28px);
    text-align: center; padding: 24px;
    z-index: 50;
  }
  .audio-overlay .btn {
    margin-top: 12px; padding: 10px 16px;
    border: 1px solid #0ea5b7; border-radius: 12px; background: #0f172a; color: #e5e7eb;
  }

  #clock { position: fixed; right: 2vw; top: 1.5vh; font-size: 2.5vw; font-weight: 600; color: #f3f4f6; background: rgba(17,24,39,.35); padding: .6vw 1vw; border-radius: .8vw; backdrop-filter: blur(6px); }
  #clock.hidden { display:none; }

  .enter { opacity:.001; }
  .enter.enter-active { transition: opacity var(--t, 400ms) ease; opacity:1; }

  ::-webkit-scrollbar { width:0; height:0; }
</style>
</head>
<body>
  <div id="stage" aria-live="off"></div>
  <div id="clock" class="hidden"></div>
  <script>
    (function () {
      const qs = new URLSearchParams(location.search);
      const userDuration   = parseInt(qs.get('duration'), 10);
      const userTransition = parseInt(qs.get('transition'), 10);
      const pollMs         = parseInt(qs.get('poll'), 10) || 5000;
      const showClock      = qs.get('clock') === '1';
      const forceSound     = qs.get('sound') === '1'; // fuerza intentar con sonido

      const state = { slides: [], index: -1, timer: null, defaults: { duration: 8000, transitionMs: 400 } };
      const stage = document.getElementById('stage');
      const clockEl = document.getElementById('clock');
      if (showClock) clockEl.classList.remove('hidden');

      async function loadPlaylist() {
        try {
          const res = await fetch('/playlist.json?ts=' + Date.now(), { cache: 'no-store' });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const json = await res.json();
          state.slides = Array.isArray(json.slides) ? json.slides : [];
          state.defaults = Object.assign(state.defaults, json.defaults || {});
        } catch (e) { console.error('Playlist load error', e); }
      }

      function cleanup(){
        if(state.timer){ clearTimeout(state.timer); state.timer=null; }
        const prev=stage.firstChild; if(prev) prev.remove();
        const ov = document.querySelector('.audio-overlay'); if(ov) ov.remove();
      }
      function resolveDuration(item){
        let d = userDuration || item.duration || state.defaults.duration;
        if(d === 'auto' && item.type === 'video') return null;
        return Number(d);
      }
      function applyFit(el,fit){ if(el.tagName==='IFRAME') return; el.style.objectFit=(fit==='cover'||fit==='contain')?fit:'contain'; }
      function fadeIn(el){ const ms = userTransition || state.defaults.transitionMs; el.style.setProperty('--t', ms+'ms'); el.classList.add('enter'); requestAnimationFrame(()=>el.classList.add('enter-active')); setTimeout(()=>el.classList.remove('enter','enter-active'), ms); }

      function showAudioOverlay(video){
        const ov = document.createElement('div');
        ov.className='audio-overlay';
        ov.innerHTML = '<div>Presiona <strong>OK</strong> o toca para activar sonido<br><button class="btn">Reproducir con sonido</button></div>';
        ov.tabIndex = 0; // permite foco para controles de TV
        document.body.appendChild(ov);

        function startSound(){
          video.muted = false;
          video.play().catch(()=>{});
          ov.remove();
        }
        ov.addEventListener('click', startSound);
        ov.addEventListener('keydown', (e)=>{ if(e.key==='Enter' || e.key===' ') startSound(); });
        ov.querySelector('.btn').addEventListener('click', startSound);
        // en Android TV, a veces necesita focus para Enter
        setTimeout(()=>ov.focus(), 0);
      }

      async function renderSlide(item){
        cleanup();
        let el;
        if(item.type==='image'){
          el=document.createElement('img');
          el.src=item.src; el.alt=item.alt||''; el.decoding='async'; el.loading='eager';
          applyFit(el,item.fit);
        } else if(item.type==='video'){
          el=document.createElement('video');
          el.src=item.src;
          el.playsInline = true;
          applyFit(el,item.fit||'cover');

          // lógica de audio
          const wantSound = forceSound || (item.muted === false);
          el.muted = !wantSound;

          // autoplay: si va con sonido, muchos navegadores bloquean el autoplay.
          // Estrategia: intentamos play(); si falla y "queremos sonido", mostramos overlay para gesto de usuario.
          // Si va silenciado, autoplay=true y loop si duration=auto.
          const auto = resolveDuration(item)===null;
          el.loop = auto;

          try {
            // intentamos reproducir lo antes posible
            const playPromise = el.play();
            if (playPromise && typeof playPromise.then === 'function') {
              await playPromise;
            }
            // si llegó aquí, ya está reproduciendo (quizá silenciado)
            if (wantSound && el.muted) {
              // forzado a mudo por política; muestra overlay para habilitar audio
              showAudioOverlay(el);
            }
          } catch (err) {
            // play() fue bloqueado (típico cuando quiere sonido). Ponemos overlay para pedir gesto.
            if (wantSound) {
              showAudioOverlay(el);
            } else {
              // si estaba silenciado y aún así falla, dejamos controles para permitir play manual
              el.controls = true;
            }
          }

          // fallback: si NO auto, avanzamos cuando termine
          el.onended = ()=>{ if(!auto) next(); };
          el.onerror = ()=> next();

        } else if(item.type==='url'){
          el=document.createElement('iframe');
          el.src=item.src;
          el.setAttribute('referrerpolicy','no-referrer');
          el.setAttribute('sandbox','allow-same-origin allow-scripts allow-forms allow-pointer-lock allow-popups');
        } else if(item.type==='text'){
          el=document.createElement('div');
          el.className='text-slide';
          el.innerHTML=item.content||'';
        } else {
          el=document.createElement('div'); el.className='text-slide'; el.textContent='Tipo no soportado: '+item.type;
        }

        el.classList.add('slide');
        stage.appendChild(el);
        fadeIn(el);

        const d = resolveDuration(item);
        if(d && d>0){ state.timer=setTimeout(next, d); }
      }

      function next(){ if(!state.slides.length) return; state.index=(state.index+1)%state.slides.length; renderSlide(state.slides[state.index]); }
      function prev(){ if(!state.slides.length) return; state.index=(state.index-1+state.slides.length)%state.slides.length; renderSlide(state.slides[state.index]); }

      function tickClock(){ const now=new Date(); const h=String(now.getHours()).padStart(2,'0'); const m=String(now.getMinutes()).padStart(2,'0'); const s=String(now.getSeconds()).padStart(2,'0'); clockEl.textContent=h+':'+m+':'+s; }
      setInterval(tickClock,1000); tickClock();

      // SSE: recarga completa al guardar desde /admin
      try { const ev=new EventSource('/events'); ev.addEventListener('reload', ()=>location.reload()); } catch(e){}

      loadPlaylist().then(()=>{ if(state.slides.length) next(); else { stage.innerHTML='<div class="text-slide">Coloca archivos en <code>/media</code> y edita <code>playlist.json</code></div>'; } });
      setInterval(loadPlaylist, pollMs);
    })();
  </script>
</body>
</html>`);
});

// -------------------- API administración --------------------
const upload = multer({
  storage: multer.diskStorage({
    destination: (_, __, cb) => cb(null, MEDIA_DIR),
    filename: (_, file, cb) => {
      const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      const out = Date.now() + '_' + safe;
      cb(null, out);
    }
  })
});

app.get('/api/playlist', requirePin, async (req, res) => {
  try { const data = await fsp.readFile(PLAYLIST_PATH, 'utf8'); res.json(JSON.parse(data)); }
  catch { res.status(500).json({ error: 'No se pudo leer playlist.json' }); }
});

app.post('/api/playlist', requirePin, async (req, res) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object') return res.status(400).json({ error: 'JSON inválido' });
    if (!Array.isArray(body.slides)) return res.status(400).json({ error: 'slides debe ser un array' });
    const canonical = { defaults: body.defaults || {}, slides: body.slides };
    await fsp.writeFile(PLAYLIST_PATH, JSON.stringify(canonical, null, 2), 'utf8');
    broadcastSSE('reload', { ts: Date.now() });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'No se pudo guardar playlist.json' });
  }
});

app.post('/api/upload', requirePin, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Archivo requerido (file)' });
  res.json({ ok: true, path: '/media/' + req.file.filename });
});

app.get('/api/media-list', requirePin, async (req, res) => {
  try {
    const files = await fsp.readdir(MEDIA_DIR);
    res.json(files.map(f => ({ name: f, url: '/media/' + f })));
  } catch {
    res.status(500).json({ error: 'No se pudo listar media' });
  }
});

app.delete('/api/media/:name', requirePin, async (req, res) => {
  try {
    const target = path.join(MEDIA_DIR, req.params.name);
    if (!target.startsWith(MEDIA_DIR)) return res.status(400).json({ error: 'Nombre inválido' });
    await fsp.unlink(target);
    res.json({ ok: true });
  } catch {
    res.status(404).json({ error: 'No se pudo borrar' });
  }
});

// -------------------- Admin UI (mobile-first, tabs, combobox; con toggle "Silenciar" en videos) --------------------
app.get('/admin', async (req, res) => {
  const pin = req.query.pin;
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1" />
<meta name="color-scheme" content="dark" />
<title>Admin</title>
<style>
  :root {
    color-scheme: dark;
    --bg:#0b0f14; --panel:#0f172a; --text:#e5e7eb; --muted:#111827;
    --line:#1f2937; --accent:#22d3ee; --danger:#ef4444;
    --radius:16px; --gap:14px;
  }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif; -webkit-tap-highlight-color: transparent; }

  header { display:flex; gap:8px; align-items:center; padding:10px 12px; position:sticky; top:0; z-index:10;
           background: linear-gradient(to right, #0b0f14, #0f172a); border-bottom:1px solid var(--line); }
  header .brand { font-weight:700; font-size:14px; opacity:.9; white-space:nowrap; }
  header .grow { flex:1 1 auto; }
  input, select, textarea, button { border-radius:12px; border:1px solid var(--line); background:var(--panel); color:var(--text); padding:10px 12px; min-height:44px; }
  input, select, textarea { width:100%; }
  button { cursor:pointer; }
  .accent { border-color:#164e63; }
  .danger { border-color:#7f1d1d; color:#fecaca; }

  main { max-width: 880px; margin: 14px auto 90px; padding: 0 12px 70px; display:flex; flex-direction:column; gap:var(--gap); }

  .tabs { display:flex; gap:10px; position:sticky; top:56px; z-index:9; background:linear-gradient(to top, #0b0f14, rgba(11,15,20,.8)); padding:8px 0; }
  .tabbtn { flex:1 1 0; text-align:center; font-weight:600; }
  .tabbtn[aria-selected="true"] { box-shadow: 0 0 0 2px rgba(34,211,238,.15) inset; border-color:#0ea5b7; }
  .panel { background:var(--panel); border:1px solid var(--line); border-radius:var(--radius); padding:12px; }

  .row { display:flex; gap:10px; flex-wrap:wrap; }
  .row > * { flex:1 1 180px; }

  .slides { display:flex; flex-direction:column; gap:10px; }
  .slide { border:1px dashed #263042; background:#0b1623; border-radius:14px; padding:12px; display:grid; gap:10px; }
  .slide .head { display:flex; justify-content:space-between; align-items:center; gap:8px; }
  .slide .type { font-size:12px; opacity:.85; }
  .slide .actions { display:flex; gap:8px; flex-wrap:wrap; }
  .slide label { font-size:12px; opacity:.8; display:block; margin-bottom:6px; }
  .slide .grid2 { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
  @media (max-width: 600px) { .slide .grid2 { grid-template-columns:1fr; } }

  .medialist { max-height: 320px; overflow:auto; border:1px solid var(--line); border-radius:12px; }
  .mediarow { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:10px; border-bottom:1px solid var(--line); }
  .mediarow:last-child { border-bottom:0; }
  .mediarow .name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .thumb { width:48px; height:36px; object-fit:cover; border-radius:8px; background:#0b0f14; border:1px solid var(--line); }

  .actionbar { position: fixed; bottom: 0; left: 0; right: 0; z-index: 20; display:flex; gap:10px; padding:10px 12px;
               background: linear-gradient(to top, #0b0f14, rgba(11,15,20,.85)); border-top:1px solid var(--line); }
  .actionbar > button { flex:1 1 auto; }

  .uploads { margin-top:10px; display:flex; flex-direction:column; gap:8px; }
  .uprow { display:grid; grid-template-columns: 1fr auto; gap:10px; align-items:center;
           border:1px solid var(--line); border-radius:12px; padding:8px; background:#0b1623; }
  .upmeta { font-size:12px; color:#9ca3af; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .upbar { width:100%; height:10px; background:#0b0f14; border:1px solid #1f2937; border-radius:999px; overflow:hidden; }
  .upbar > div { height:100%; width:0%; background:#22d3ee; }
</style>
</head>
<body>
<header>
  <div class="brand">Admin</div>
  <div class="grow"></div>
  <input id="pin" placeholder="PIN" value="${pin ? pin.replace(/[^0-9a-zA-Z]/g,'') : ''}" style="max-width:120px" />
  <button id="btnLoad" class="accent">Cargar</button>
  <button id="btnSave" class="accent">Guardar</button>
</header>

<main>
  <nav class="tabs" role="tablist" aria-label="Secciones">
    <button id="tabPlay" class="tabbtn accent" role="tab" aria-controls="panelPlay" aria-selected="true">Playlist</button>
    <button id="tabMedia" class="tabbtn accent" role="tab" aria-controls="panelMedia" aria-selected="false">Medios</button>
  </nav>

  <section id="panelPlay" class="panel" role="tabpanel" aria-labelledby="tabPlay">
    <div class="row">
      <div>
        <label>Duración por defecto (ms)</label>
        <input id="defDuration" type="number" min="0" step="100" />
      </div>
      <div>
        <label>Transición (ms)</label>
        <input id="defTransition" type="number" min="0" step="50" />
      </div>
    </div>

    <div class="row" style="margin-top:6px">
      <button id="btnAddText">+ Texto</button>
      <button id="btnAddImage">+ Imagen</button>
      <button id="btnAddVideo">+ Video</button>
      <button id="btnAddUrl">+ URL</button>
    </div>

    <div id="slides" class="slides" style="margin-top:10px"></div>
  </section>

  <section id="panelMedia" class="panel" role="tabpanel" aria-labelledby="tabMedia" hidden>
    <div class="row">
      <div style="flex:1 1 100%">
        <label>Seleccionar archivos</label>
        <input type="file" id="file" multiple style="width:100%" />
      </div>
    </div>
    <div class="row" style="justify-content:flex-end; margin-top:10px">
      <button id="btnUpload" class="accent">Subir</button>
      <button id="btnRefreshMedia" class="accent">Refrescar</button>
    </div>
    <div id="uploads" class="uploads" aria-live="polite"></div>
    <div id="mediaList" class="medialist" style="margin-top:10px"></div>
    <p style="font-size:12px; opacity:.7; margin-top:8px">Los medios subidos aparecen en los combobox de <em>src</em> de cada slide.</p>
  </section>
</main>

<div class="actionbar">
  <button id="barLoad" class="accent">Cargar</button>
  <button id="barSave" class="accent">Guardar</button>
</div>

<script>
(function(){
  const $ = (s, el=document)=>el.querySelector(s);

  // Tabs
  const tabPlay = $('#tabPlay'), tabMedia = $('#tabMedia');
  const panelPlay = $('#panelPlay'), panelMedia = $('#panelMedia');
  function selectTab(which){
    const play = which==='play';
    tabPlay.setAttribute('aria-selected', play?'true':'false');
    tabMedia.setAttribute('aria-selected', play?'false':'true');
    panelPlay.hidden = !play;
    panelMedia.hidden = play;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  tabPlay.onclick = ()=>selectTab('play');
  tabMedia.onclick = ()=>selectTab('media');

  // Admin
  const pinEl = $('#pin');
  const defDurationEl = $('#defDuration');
  const defTransitionEl = $('#defTransition');
  const slidesEl = $('#slides');
  function authHeaders(){ return { 'x-admin-pin': pinEl.value.trim() }; }
  function el(tag, attrs={}, ...children){ const n=document.createElement(tag); Object.entries(attrs).forEach(([k,v])=> (k in n)? n[k]=v : n.setAttribute(k,v)); children.forEach(c=>n.append(c)); return n; }
  function textareaGrow(t){ t.style.height='0px'; t.style.height=(t.scrollHeight+6)+'px'; }

  // Cache de medios
  let mediaCache = [];
  const IMG_EXT = ['.jpg','.jpeg','.png','.gif','.webp','.bmp','.svg'];
  const VID_EXT = ['.mp4','.webm','.ogg','.mov','.mkv'];
  const isImg = (f)=> IMG_EXT.some(ext=>f.toLowerCase().endsWith(ext));
  const isVid = (f)=> VID_EXT.some(ext=>f.toLowerCase().endsWith(ext));
  function byType(type){
    if (type==='image') return mediaCache.filter(m=>isImg(m.name));
    if (type==='video') return mediaCache.filter(m=>isVid(m.name));
    return mediaCache;
  }

  // Slides
  let slides = [];
  function moveSlide(i, delta){
    const j = i + delta;
    if (j < 0 || j >= slides.length) return;
    const tmp = slides[i]; slides[i] = slides[j]; slides[j] = tmp;
    renderSlides();
  }

  function slideView(item, idx){
    const wrap = el('div', { className:'slide' });

    const head = el('div', { className:'head' },
      el('div', { className:'type' }, item.type === 'image' ? 'Imagen' : item.type === 'video' ? 'Video' : item.type === 'url' ? 'URL (iframe)' : 'Texto'),
      el('div', { className:'actions' },
        el('button', { onclick: ()=> moveSlide(idx, -1) }, '↑'),
        el('button', { onclick: ()=> moveSlide(idx, +1) }, '↓'),
        el('button', { className:'danger', onclick: ()=>{ slides.splice(idx,1); renderSlides(); } }, 'Eliminar')
      )
    );

    let body;
    if (item.type === 'text') {
      body = el('div', {},
        el('label', {}, 'Contenido'),
        el('textarea', { value:item.content||'', oninput:e=>{ item.content=e.target.value; textareaGrow(e.target); } }),
        el('label', { style:'margin-top:8px' }, 'Duración (ms)'),
        el('input', { type:'number', value:item.duration??'', oninput:e=> item.duration = Number(e.target.value) || '' })
      );
      setTimeout(()=> textareaGrow(body.querySelector('textarea')), 0);
    } else if (item.type === 'image' || item.type === 'video') {
      const srcSel = el('select', { onchange:e=> item.src = e.target.value || '' });
      function fillSrc(){
        const list = byType(item.type);
        srcSel.innerHTML = '';
        srcSel.append(el('option', { value:'' }, '— seleccionar —'));
        const exists = !!list.find(m => m.url === item.src);
        if(item.src && !exists) srcSel.append(el('option', { value:item.src, selected:true }, '(personalizado) ' + item.src));
        list.forEach(m=>{
          const o = el('option', { value:m.url }, m.name);
          if(m.url === item.src) o.selected = true;
          srcSel.append(o);
        });
      }
      fillSrc();

      // Campos comunes de imagen/video
      const fitSel = el('select', { onchange:e=> item.fit = e.target.value },
        ...['contain','cover'].map(v=>{ const o=el('option',{value:v},v); if((item.fit||'contain')===v) o.selected=true; return o; })
      );

      const durationInput = el('input', {
        value: item.duration ?? '',
        oninput: e => { const v=e.target.value.trim(); item.duration = v===''? '' : (v==='auto'?'auto':Number(v)||''); }
      });

      const grid = el('div', { className:'grid2' },
        el('div', {}, el('label', {}, 'src'), srcSel),
        el('div', {}, el('label', {}, 'fit'), fitSel)
      );

      if (item.type === 'video') {
        // Toggle Silenciar (para permitir sonido)
        if (typeof item.muted === 'undefined') item.muted = true; // por compatibilidad hacia atrás
        const muteWrap = el('div', {},
          el('label', {}, 'Silenciar (autoplay seguro)'),
          (()=>{
            const chk = el('input', { type:'checkbox', checked: item.muted===true, onchange: e => item.muted = e.target.checked });
            chk.style.minHeight = '0'; // estilo
            return chk;
          })()
        );

        body = el('div', {},
          grid,
          el('div', { style:'margin-top:8px' }, el('label', {}, 'Duración (ms) o "auto"'), durationInput),
          el('div', { style:'margin-top:8px' }, muteWrap)
        );
      } else {
        body = el('div', {},
          grid,
          el('div', { style:'margin-top:8px' }, el('label', {}, 'Duración (ms)'), durationInput)
        );
      }

      body._refreshSrc = fillSrc;
    } else if (item.type === 'url') {
      body = el('div', {},
        el('label', {}, 'src'),
        el('input', { value:item.src||'', oninput:e=> item.src = e.target.value }),
        el('label', { style:'margin-top:8px' }, 'Duración (ms)'),
        el('input', { type:'number', value:item.duration??'', oninput:e=> item.duration = Number(e.target.value) || '' })
      );
    } else {
      body = el('div', {}, 'Tipo no soportado');
    }

    wrap.append(head, body);
    return wrap;
  }

  function renderSlides(){
    slidesEl.innerHTML = '';
    slides.forEach((s,i)=>{
      const v = slideView(s,i);
      slidesEl.append(v);
    });
    slidesEl.querySelectorAll('.slide > div:nth-child(2)').forEach(body=>{
      if(body && body._refreshSrc) try { body._refreshSrc(); } catch {}
    });
  }

  async function loadPlaylist(){
    const res = await fetch('/api/playlist', { headers: authHeaders() });
    if(!res.ok){ alert('PIN inválido o error cargando'); return; }
    const data = await res.json();
    slides = Array.isArray(data.slides) ? data.slides : [];
    defDurationEl.value = (data.defaults && data.defaults.duration) || 8000;
    defTransitionEl.value = (data.defaults && data.defaults.transitionMs) || 400;
    renderSlides();
  }
  async function savePlaylist(){
    const body = {
      defaults: { duration: Number(defDurationEl.value)||8000, transitionMs: Number(defTransitionEl.value)||400 },
      slides
    };
    const res = await fetch('/api/playlist', {
      method:'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(body)
    });
    if(!res.ok){ alert('No se pudo guardar'); return; }
    alert('Guardado ✓. Los players se están recargando.');
  }

  // Botones header / actionbar
  $('#btnLoad').onclick = loadPlaylist;
  $('#btnSave').onclick = savePlaylist;
  $('#barLoad').onclick = loadPlaylist;
  $('#barSave').onclick = savePlaylist;

  // Adders
  $('#btnAddText').onclick = ()=>{ slides.push({ type:'text', content:'Nuevo anuncio', duration:4000 }); renderSlides(); };
  $('#btnAddImage').onclick = ()=>{ slides.push({ type:'image', src:'', fit:'cover', duration:8000 }); renderSlides(); };
  $('#btnAddVideo').onclick = ()=>{ slides.push({ type:'video', src:'', fit:'cover', duration:'auto', muted:true }); renderSlides(); };
  $('#btnAddUrl').onclick = ()=>{ slides.push({ type:'url', src:'https://', duration:15000 }); renderSlides(); };

  // ---- Subida con progreso (SIN DnD) ----
  const fileInput = $('#file');
  const mediaList = $('#mediaList');
  const uploadsEl = $('#uploads');
  const inflight = new Map();
  let pendingFiles = [];

  function fmtBytes(b){ if(b===0) return '0 B'; const k=1024, sizes=['B','KB','MB','GB','TB']; const i=Math.floor(Math.log(b)/Math.log(k)); return (b/Math.pow(k,i)).toFixed((i<2)?1:2)+' '+sizes[i]; }
  function fmtTime(sec){ if(!isFinite(sec)||sec<0) return '—'; const m=Math.floor(sec/60), s=Math.round(sec%60); return (m>0?m+'m ':'')+s+'s'; }
  function addUploadRow(label){
    const row = document.createElement('div'); row.className='uprow';
    const left = document.createElement('div');
    const name = document.createElement('div'); name.className='upmeta'; name.textContent = label;
    const bar = document.createElement('div'); bar.className='upbar'; const fill=document.createElement('div'); bar.appendChild(fill);
    const stats = document.createElement('div'); stats.className='upmeta'; stats.style.marginTop='4px'; stats.textContent='Preparando…';
    left.append(name, bar, stats);
    const actions = document.createElement('div'); const cancelBtn=document.createElement('button'); cancelBtn.textContent='Cancelar'; cancelBtn.className='danger'; actions.append(cancelBtn);
    row.append(left, actions); uploadsEl.prepend(row);
    return { row, bar: fill, meta: stats, cancelBtn };
  }
  function uploadFile(file, key){
    const { row, bar, meta, cancelBtn } = addUploadRow(file.name + ' (' + fmtBytes(file.size) + ')');
    const fd = new FormData(); fd.append('file', file);
    const xhr = new XMLHttpRequest(); inflight.set(key, { xhr, row, bar, meta, startedAt: Date.now() });
    xhr.open('POST', '/api/upload'); Object.entries({ 'x-admin-pin': pinEl.value.trim() }).forEach(([k,v])=> xhr.setRequestHeader(k, v));
    xhr.upload.onprogress = (e)=>{ if(!e.lengthComputable) return; const p=Math.round((e.loaded/e.total)*100); bar.style.width=p+'%'; const t=(Date.now()-inflight.get(key).startedAt)/1000; const sp=e.loaded/t; const eta=(e.total-e.loaded)/(sp||1); meta.textContent=p+'% — '+fmtBytes(e.loaded)+' / '+fmtBytes(e.total)+' — '+fmtBytes(sp)+'/s — ETA '+fmtTime(eta); };
    xhr.onload = ()=>{ if(xhr.status>=200&&xhr.status<300){ bar.style.width='100%'; meta.textContent='Completado ✓'; setTimeout(()=>{ row.style.opacity=.8; },300); refreshMedia(); } else { meta.textContent='Error '+xhr.status+': '+(xhr.responseText||'al subir'); row.style.outline='1px solid #ef4444'; } inflight.delete(key); };
    xhr.onerror = ()=>{ meta.textContent='Error de red'; row.style.outline='1px solid #ef4444'; inflight.delete(key); };
    cancelBtn.onclick = ()=>{ try{xhr.abort();}catch{} meta.textContent='Cancelado'; row.style.opacity=.6; inflight.delete(key); };
    xhr.send(fd);
  }
  async function refreshMedia(){
    const res = await fetch('/api/media-list', { headers: { 'x-admin-pin': pinEl.value.trim() } });
    if(!res.ok){ mediaList.textContent='Error listando medios'; return; }
    const items = await res.json(); mediaCache = items; mediaList.innerHTML = '';
    items.forEach(it => {
      const row = document.createElement('div'); row.className='mediarow';
      const left = document.createElement('div'); left.style.cssText='display:flex; align-items:center; gap:10px; min-width:0';
      const name = document.createElement('div'); name.className='name'; name.textContent = it.name;
      const thumb = /\.(jpg|jpeg|png|gif|webp|bmp|svg)$/i.test(it.name) ? Object.assign(document.createElement('img'), {className:'thumb', src: it.url}) : Object.assign(document.createElement('div'), {className:'thumb'});
      left.append(thumb, name);
      const actions = document.createElement('div'); actions.style.cssText='display:flex; gap:8px; flex-wrap:wrap';
      const open = document.createElement('a'); open.href = it.url; open.target='_blank'; open.rel='noopener'; open.className='accent'; open.style.cssText='text-decoration:none; padding:10px 12px; border:1px solid var(--line); border-radius:12px'; open.textContent='Abrir';
      const del = document.createElement('button'); del.className='danger'; del.textContent='Borrar';
      del.onclick = async ()=> { if(!confirm('¿Borrar '+it.name+'?')) return; const r = await fetch('/api/media/'+encodeURIComponent(it.name), { method:'DELETE', headers:{ 'x-admin-pin': pinEl.value.trim() } }); if(r.ok) refreshMedia(); };
      actions.append(open, del); row.append(left, actions); mediaList.append(row);
    });
    renderSlides(); // actualizar combobox de src
  }
  const fileInput2 = $('#file'); const btnUpload = $('#btnUpload');
  const uploadsEl2 = $('#uploads'); let pendingFiles2=[];
  fileInput2.addEventListener('change', (e)=>{ pendingFiles2 = Array.from(e.target.files||[]); });
  btnUpload.addEventListener('click', ()=>{ if(!pendingFiles2.length){ alert('Selecciona uno o más archivos'); return; } pendingFiles2.forEach((f, i)=> uploadFile(f, 'k'+Date.now()+i)); fileInput2.value=''; pendingFiles2=[]; });

  $('#btnRefreshMedia').onclick = refreshMedia;

  // Autoload si llega ?pin=
  if(pinEl.value){ loadPlaylist(); refreshMedia(); }
})();
</script>
</body>
</html>`);
});

app.get('/healthz', (_, res) => res.send('ok'));

// -------------------- Inicio --------------------
ensureBaseFiles().then(() => {
  app.listen(PORT, () => {
    console.log('✅ Digital Signage (dark) en http://localhost:' + PORT);
    console.log('Admin: http://localhost:' + PORT + '/admin?pin=' + ADMIN_PIN);
    console.log('Sugerencia player: /?clock=1  | Forzar audio en pruebas: /?sound=1');
  });
});
