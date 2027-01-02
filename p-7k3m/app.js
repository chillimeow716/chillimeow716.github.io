'use strict';
const $ = id => document.getElementById(id);

// ---- 分區：代號 → 名稱 ----
const ZONES = [
  ['0', '0 總類'], ['1', '1 哲學'], ['2', '2 宗教'], ['3', '3 科學'], ['4', '4 應用科學'],
  ['5', '5 社會科學'], ['6', '6 中國史地'], ['7', '7 世界史地'],
  ['80', '80 語言文字'], ['81', '81–84 文學總論、中國文學'],
  ['85', '85 散文、小說等（850–859）'], ['86', '86 日韓、東方文學'], ['87', '87 西洋文學'], ['88', '88–89 其他文學、新聞'],
  ['9', '9 藝術'], ['E', '英文書（E）'], ['R', '參考書（R）'], ['A', '視聽資料（DVD、CD）'], ['N', '沒有分類號'], ['X', '2樓新書區（限館閱）'],
];
const ZN = Object.fromEntries(ZONES);
// 855 散文、857 小說在 115-12-30 併入 85。舊手機、舊備份、雲端舊紀錄裡的代號，讀進來時換成新的
const newZ = z => z === '855' || z === '857' ? '85' : z;
function zoneOf(no, call, av) {
  if (av || /^[VU]\d/i.test(no) || /^(VD|CD|VC|RC|AC|CP|DVD)\b/i.test(call)) return 'A';
  if (/^E\b/.test(call)) return 'E';
  if (/^R\b/.test(call)) return 'R';
  if (/^v\s/.test(call)) return 'N';
  const m = call.match(/(?:^|[^\d.])(\d{3})(?=[.\s]|$)/);   // 剛好三碼才是分類號；四碼以上是作者號（例如 Book 0071 2009），當成沒有分類號
  if (!m) return 'N';
  const c = m[1];
  if (c[0] !== '8') return c[0];
  if ('1234'.includes(c[1])) return '81';
  if ('89'.includes(c[1])) return '88';
  return c.slice(0, 2);
}

// ---- 手機內儲存 ----
let idb;
const openDb = () => new Promise((ok, no) => {
  const r = indexedDB.open('ntsh-inventory', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('scans', { keyPath: 'no' }); };
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
});
const tx = (store, mode, fn) => new Promise((ok, no) => {
  const t = idb.transaction(store, mode), q = fn(t.objectStore(store));
  t.oncomplete = () => ok(q && q.result); t.onerror = t.onabort = () => no(t.error);
});
const save = fn => tx('scans', 'readwrite', fn).catch(() => say('存檔失敗！請先備份，並檢查手機空間。', 9000));

// ---- 狀態 ----
let books = new Map();   // 登錄號 → {no, call, title, z, out}
let counts = {};         // 分區 → {all, out}
let meta = { name: '' };
const scans = new Map(); // 登錄號 → {no, s:1正常|3破損, t:時間, z:在哪一區刷到, who}
let titles = {}, tver = '';   // 正確書名：系統把 ISBN 相同的書併成一筆，書名會錯，用登錄號換回來
let labels = {};         // 志工看書標輸入的索書號：登錄號 → {c:索書號, t:時間, who}，最優先
let fix = {};            // 補號清單：登錄號 → 新索書號（全誼已改、內建清單還沒重做的書）
let zone = '', shelf = 0, last = null, tab = 'miss', shown = 100;

function parseTsv(text) {
  books = new Map();
  for (const line of text.split('\n')) {
    const [no, call0 = '', title0 = '', av = '', out = '', loc = ''] = line.split('\t'), call = labels[no]?.c || fix[no] || call0, title = titles[no] || title0;
    if (no) books.set(no, { no, call, title, z: loc === 'N' ? 'X' : zoneOf(no, call, av === 'A'), out: out === '1' });
  }
  counts = {};
  for (const b of books.values()) { const c = counts[b.z] ||= { all: 0, out: 0 }; c.all++; if (b.out) c.out++; }
}
// 館藏清單和連線設定都用密碼加密（PBKDF2 + AES-GCM）。解開後把金鑰存在這支手機，之後清單有新版會自動更新。
let akey = null, cfg = null;
async function grab(name) { const r = await fetch(`${name}?t=${Date.now()}`, { cache: 'no-store' }); if (!r.ok) throw Error('下載失敗，請檢查網路'); return new Uint8Array(await r.arrayBuffer()); }
async function dec(d, key) { return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: d.slice(16, 28) }, key, d.slice(28))); }
async function unlock(pw) {
  const d = await grab('cfg.bin');
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '')), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: d.slice(0, 16), iterations: 600000 }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  try { cfg = JSON.parse(await dec(d, key)); } catch { throw Error('密碼不對，請再試一次'); }
  akey = key; await tx('kv', 'readwrite', k => { k.put(key, 'key'); });
}
async function loadList() {
  const t = await dec(await grab('data.bin'), akey); meta = { name: cfg.name, ver: cfg.ver };
  await tx('kv', 'readwrite', k => { k.put(t, 'base'); k.put(t, 'books'); k.put(meta, 'meta'); k.put(cfg, 'cfg'); });
  parseTsv(t);
}
async function refresh() {   // 開網頁時檢查有沒有新版清單或連線設定
  try { cfg = JSON.parse(await dec(await grab('cfg.bin'), akey)); } catch (e) { if (e.name === 'OperationError') { gate(true); $('ge').textContent = '密碼已更換，請重新輸入。'; } return; }
  if (cfg.ver !== meta.ver) { await loadList(); drawZones(); head(); say('館藏清單已更新到最新版', 4000); }
  else await tx('kv', 'readwrite', k => { k.put(cfg, 'cfg'); });
  await loadFix();
}
// 補號清單 fix.json：全誼補好索書號後，把「登錄號：新索書號」加進去，所有手機會自動套用，不用重做 data.bin
async function loadFix() {
  let f, tv, tn;
  try {
    const r = await fetch(`fix.json?t=${Date.now()}`, { cache: 'no-store' }); if (!r.ok) return; const j = await r.json(); f = j.calls; tv = j.titles;
    if (tv && tv !== tver) { const q = await fetch(`titles.json?v=${tv}`); if (q.ok) tn = await q.json(); }
  } catch { if (!f) return; }
  if (tn) { titles = tn; tver = tv; await tx('kv', 'readwrite', k => { k.put({ v: tver, m: titles }, 'titles'); }); }
  if (!f || (!tn && JSON.stringify(f) === JSON.stringify(fix))) return;
  const text = await tx('kv', 'readonly', k => k.get('books')); if (!text) return;
  const was = new Map([...Object.keys(fix), ...Object.keys(f)].map(no => [no, books.get(no)?.z]));
  fix = f; await tx('kv', 'readwrite', k => { k.put(f, 'fix'); }); parseTsv(text);
  // 分區變了的書，由當初刷的那支手機重送一次，雲端試算表才會跟著改
  for (const [no, z] of was) { const r = scans.get(no); if (r && books.get(no)?.z !== z && r.who === me()) { r.y = 0; save(s => s.put(r)); } }
  drawZones(); head(); if (!$('p-list').hidden) drawList(); if (!$('p-all').hidden) drawAll(); kick();
  say('書名和索書號已更新', 3000);
}
function gate(locked) { $('gate').hidden = !locked; $('p-main').hidden = document.querySelector('nav').hidden = locked; }
function drawZones() {
  const v = zone || $('zone').value;
  $('zone').replaceChildren(...ZONES.filter(([k]) => counts[k]).map(([k, n]) => new Option(`${n}（${counts[k].all.toLocaleString()} 冊）`, k)));
  if (counts[v]) $('zone').value = v;
  $('load').textContent = `館藏清單 ${books.size.toLocaleString()} 冊已備妥`;
  $('meta').textContent = `目前使用：${meta.name}，${books.size.toLocaleString()} 冊。`;
  $('go').disabled = !books.size;
}

// ---- 登錄號 ----
const me = () => $('who').value.trim();
function clean(raw) { return String(raw ?? '').normalize('NFKC').replace(/[*\s]/g, ''); }
function find(raw, typed) {
  const c = clean(raw), u = c.toUpperCase();
  const tries = [c, u];
  if (/^0[0-9A-Z]\d{6}$/.test(u)) tries.push(u.slice(1));      // 系統 8 碼 → 書上 7 碼
  if (typed && /^\d{1,6}$/.test(u)) tries.push(u.padStart(7, '0')); // 手動輸入可省略前面的 0
  return tries.find(t => books.has(t)) || null;
}

// ---- 聲音 ----
// iPhone 開靜音時，網頁音效預設不會響；audioSession 設成 playback 才會照樣出聲。舊版 iOS 改用 <audio>。
const SOUND = {   // [頻率, 開始秒, 長度]
  ok: [[1760, 0, .13]],                                   // 嗶
  dup: [[520, 0, .12], [520, .18, .12]],                  // 嘟嘟（刷過了）
  warn: [[1320, 0, .12], [880, .15, .12], [587, .3, .2]], // 三個音往下（放錯區）
  bad: [[196, 0, .5]],                                    // 長低音（清單沒有、刷錯碼）
  done: [[1047, 0, .1], [1319, .12, .1], [1568, .24, .2]],
};
let ac = null; const tags = {};
function wav(notes) {
  const R = 22050, len = Math.ceil((Math.max(...notes.map(n => n[1] + n[2])) + .03) * R), b = new DataView(new ArrayBuffer(44 + len * 2));
  const w = (o, t) => [...t].forEach((c, i) => b.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); b.setUint32(4, 36 + len * 2, true); w(8, 'WAVEfmt '); b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, 1, true);
  b.setUint32(24, R, true); b.setUint32(28, R * 2, true); b.setUint16(32, 2, true); b.setUint16(34, 16, true); w(36, 'data'); b.setUint32(40, len * 2, true);
  for (const [f, at, d] of notes) for (let i = 0, n = d * R | 0, o = at * R | 0; i < n; i++) {
    const t = i / R, env = Math.min(1, i / 60, (n - i) / 400), x = Math.sin(2 * Math.PI * f * t) + .4 * Math.sin(6 * Math.PI * f * t);
    b.setInt16(44 + (o + i) * 2, x * env * 21000, true);
  }
  return new Blob([b.buffer], { type: 'audio/wav' });
}
async function initSound() {   // 一定要在按鈕的動作裡呼叫
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
  for (const k in SOUND) if (!tags[k]) { const a = tags[k] = new Audio(URL.createObjectURL(wav(SOUND[k]))); a.preload = 'auto'; a.muted = true; a.play().then(() => { a.pause(); a.currentTime = 0; a.muted = false; }).catch(() => { a.muted = false; }); }
  if (!ac) {
    ac = new (window.AudioContext || window.webkitAudioContext)(); ac.buf = {};
    for (const k in SOUND) ac.decodeAudioData(await wav(SOUND[k]).arrayBuffer(), b => { ac.buf[k] = b; });
  }
  ac.resume();
}
let played = [];
function tone(kind) {
  navigator.vibrate?.({ ok: 60, dup: [60, 60, 60], done: 80 }[kind] || [200, 80, 200]);
  played.push(kind); if (played.length > 50) played.shift();
  if (ac && ac.state !== 'running') ac.resume().catch(() => {});
  const old = /iPhone|iPad/.test(navigator.userAgent) && !navigator.audioSession;
  if (ac?.buf[kind] && ac.state === 'running' && !old) { const n = ac.createBufferSource(); n.buffer = ac.buf[kind]; n.connect(ac.destination); n.start(); }
  else if (tags[kind]) { tags[kind].currentTime = 0; tags[kind].play().catch(() => {}); }
}
function show(kind, st, title, sub, snd) {
  const el = $('res'), a = document.createElement('span'), b = document.createElement('strong'), c = document.createElement('span');
  a.className = 'st'; a.textContent = st; b.textContent = title; c.className = 'sub'; c.textContent = sub || '';
  el.className = kind; el.replaceChildren(a, b, c);
  if (snd !== false && kind) tone(snd || kind);
}

// ---- 入帳規則 ----
// 在自己的分區刷到才算「已盤到」；在別區刷到只記「待歸位」，等放回去、在自己的分區再刷一次才入帳。
// 沒有分類號的書也一樣：先記待歸位，補好索書號，或在「沒有分類號」這一區再刷一次才入帳。
const booked = r => { const b = books.get(r.no); return !!b && b.z === r.z; };
const where = b => b.z === 'N' ? '沒有分類號，請交給館員查索書號' : `應該在：${ZN[b.z]}`;
const waiting = r => { const b = books.get(r.no); return !!b && !booked(r); };
// 兩筆紀錄衝突時：已入帳的優先，其次看誰比較新
const wins = (n, o) => !o || (booked(n) !== booked(o) ? booked(n) : n.t > o.t);

// ---- 刷一本 ----
function scan(raw, typed) {
  const c = clean(raw);
  if (!c || !zone) return;
  if (/^97[89]\d{10}$/.test(c)) return show('bad', '這是 ISBN', '請刷圖書館貼的登錄號條碼', c);
  if (c.length > 12 || !/^[0-9A-Za-z-]+$/.test(c)) return show('bad', '不是登錄號', c.slice(0, 40), '沒有記錄');
  const no = find(c, typed) || c.toUpperCase(), b = books.get(no), old = scans.get(no);
  const right = b && b.z === zone, back = old && waiting(old) && right;
  if (b && unsure(b)) {   // 分類號是推估的，或根本沒有：先記下來，再請盤點人看書標輸入
    if (!old || back) { put({ no, s: old?.s === 3 ? 3 : 1, t: Date.now(), z: zone, who: me() }); shelf++; last = no; } else last = null;
    head(); show('ask', '請看書標，輸入分類號', b.title, `${no}　這本書的分類號還沒確認`, 'warn'); askLabel(no, true); return;
  }
  if (old && !back) {
    last = null;
    if (waiting(old)) return show('warn', '已記成待歸位，請放回去', b.title, `${no}　${b.call}　${where(b)}`);
    if (b && !right) return show('warn', '這本已盤到，但又跑到別區了', b.title, `${no}　${b.call}　${where(b)}`);
    return show('dup', old.who && old.who !== me() ? `${old.who} 已經刷過這本` : '這本刷過了，不重複計算', b ? b.title : '清單裡沒有這本', `${no}　${b ? b.call : ''}　${when(old.t)}`);
  }
  const rec = { no, s: old?.s === 3 ? 3 : 1, t: Date.now(), z: zone, who: me() };
  put(rec); last = no; shelf++;
  if (!b) show('bad', '清單裡沒有這本', no, '已記下來。請把書先放旁邊，之後查系統。');
  else if (b.z !== zone) show('warn', b.z === 'N' ? '沒有分類號，記成待歸位，請抽出來' : '放錯區，記成待歸位，請抽出來', b.title, `${no}　${b.call}　${where(b)}`);
  else show('ok', back ? '已歸位，入帳了' : b.out ? '盤到了（系統顯示借出中，請查一下）' : '盤到了', b.title, `${no}　${b.call}`);
  head();
}
// ---- 書標分類號 ----
const unsure = b => b.z === 'N' || / \(推估\)$/.test(b.call);
const zoneOfLabel = (no, c) => zoneOf(no, c, false);
function fullLabel(no, raw) {   // 只輸入分類號時，後面接上系統原有的作者號、冊次
  const c = String(raw).normalize('NFKC').replace(/[。．]/g, '.').replace(/\s+/g, ' ').trim().toUpperCase().replace(/\b([VC])\.?(?=\d)/g, m => m[0].toLowerCase() + '.');
  if (!/^((R|E|BOOK) )?\d{3}(\.\d+)?( |$)/.test(c) || zoneOfLabel(no, c) === 'N') return '';
  const m = c.match(/^(?:(?:R|E|BOOK) )?\d{3}(?:\.\d+)?$/); if (!m) return c.slice(0, 30);
  const o = books.get(no).call.replace(/ \(推估\)$/, ''), rest = o.replace(/^(v|R|E|Book)\s+/i, '').replace(/^\d{3}(\.\d+)?(\s+|$)/, '');
  return `${c} ${rest}`.replace(/\s+/g, ' ').trim().slice(0, 30);
}
function setBook(no, call) {   // 只改這一本，各區冊數跟著調整
  const b = books.get(no); if (!b) return;
  const z = b.z === 'X' || b.z === 'A' ? b.z : zoneOf(no, call, false);
  if (z !== b.z) { const a = counts[b.z], n = counts[z] ||= { all: 0, out: 0 }; a.all--; n.all++; if (b.out) { a.out--; n.out++; } }
  b.call = call; b.z = z;
}
const saveLabels = () => tx('kv', 'readwrite', k => { k.put(labels, 'labels'); });
function putLabel(no, c) {
  const t = Date.now(), who = me(); labels[no] = { c, t, who }; saveLabels(); setBook(no, c);
  const r = { no: '@L' + no, s: 1, t, z: c, who }; outbox.set(r.no, r); save(s => s.put(r));
}
function askLabel(no, scanning) {
  const b = books.get(no); if (!b) return;
  $('lt').textContent = b.title; $('ln').textContent = `登錄號 ${no}`; $('lc').value = ''; $('le').textContent = '';
  const d = $('ld');
  $('lf').onsubmit = e => {
    e.preventDefault(); const c = fullLabel(no, $('lc').value);
    if (!c) return $('le').textContent = '請輸入書標第一行的號碼，例如 244.9。不是條碼下面的登錄號。';
    putLabel(no, c); let r = scans.get(no);
    if (scanning && zone && b.z === zone && (!r || !booked(r))) { r = { no, s: r?.s === 3 ? 3 : 1, t: Date.now(), z: zone, who: me() }; put(r); last = no; }
    else if (r) { r.y = 0; save(s => s.put(r)); kick(300); } else kick(300);
    d.close(); drawZones(); head();
    if (scanning) b.z === zone ? show('ok', '分類號已記下，盤到了', b.title, `${no}　${b.call}`) : show('warn', '書標是別區的，請抽出來', b.title, `${no}　${b.call}　${where(b)}`);
    else { drawList(); say(`已記下：${b.call}`); }
  };
  $('lx').onclick = () => d.close();
  d.onclose = () => { if (scanning && unsure(b)) show('ask', '已記下這本，書標待確認', b.title, `${no}　書請留在原位。之後可到「結果」的「書標待確認」補輸入`, false); };
  d.showModal(); $('lc').blur();
}
function stats(z) {
  let got = 0, wait = 0;
  for (const r of scans.values()) if (books.get(r.no)?.z === z) booked(r) ? got++ : wait++;
  const all = counts[z]?.all || 0;
  let out = 0;
  if (counts[z]?.out) for (const b of books.values()) if (b.z === z && b.out && !scans.has(b.no)) out++;
  return { all, got, wait, out, miss: all - got - wait - out };
}
function head() {
  $('shn').textContent = shelf;
  $('prog').hidden = !zone;
  if (!zone) return;
  const s = stats(zone);
  $('title').textContent = ZN[zone];
  $('progt').textContent = `已盤到 ${s.got.toLocaleString()}／${s.all.toLocaleString()} 冊`;
  $('progi').style.width = (s.all ? s.got / s.all * 100 : 0) + '%';
}

// ---- 鏡頭 ----
let stream = null, run = 0;
const cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
ZXingWASM.prepareZXingModule({ overrides: { locateFile: p => p.endsWith('.wasm') ? 'zxing_reader.wasm' : p } });
async function camOn() {
  if (stream) return;
  if (!navigator.mediaDevices?.getUserMedia) return say('這個瀏覽器不能開鏡頭。請用 Safari 或 Chrome 開啟，或改用條碼機。', 7000);
  const id = ++run;
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
    if (id !== run) return s.getTracks().forEach(t => t.stop());
    stream = s; $('v').srcObject = s; await $('v').play();
    const tr = s.getVideoTracks()[0], cap = tr.getCapabilities?.() || {};
    $('torch').hidden = !cap.torch; $('torch').textContent = '開燈';
    $('camb').textContent = '關鏡頭';
    loop(id);
  } catch (e) {
    if (id !== run) return;
    camOff();
    say(e.name === 'NotAllowedError' ? '鏡頭沒有打開。請到瀏覽器設定允許使用相機，或改用條碼機。' : '開不了鏡頭，請關掉其他用鏡頭的 App 再試。', 7000);
  }
}
function camOff() {
  run++; stream?.getTracks().forEach(t => t.stop()); stream = null; $('v').srcObject = null;
  $('torch').hidden = true; $('camb').textContent = '開鏡頭';
}
async function loop(id) {
  const v = $('v'); let cand = '', hits = 0, held = '', gone = 0;
  while (id === run) {
    if (v.videoWidth && !$('ld').open) {
      // 只看黃框附近，避免讀到旁邊的書
      const w = v.videoWidth, h = v.videoHeight, box = v.getBoundingClientRect();
      const k = Math.max(box.width / w, box.height / h) || 1;
      const sw = Math.min(w, box.width / k * .92), sh = Math.min(h, box.height / k * .42);
      const f = Math.min(1, 1280 / sw);
      cv.width = sw * f | 0; cv.height = sh * f | 0;
      cx.drawImage(v, (w - sw) / 2, (h - sh) / 2, sw, sh, 0, 0, cv.width, cv.height);
      let code = '';
      try {
        const r = await ZXingWASM.readBarcodes(cx.getImageData(0, 0, cv.width, cv.height), { formats: ['Code39', 'Code128', 'Codabar', 'Code93'], tryHarder: true, maxNumberOfSymbols: 3 });
        const ok = r.filter(x => x.isValid !== false && clean(x.text).length >= 4);
        const d = x => Math.abs((x.position.topLeft.y + x.position.bottomRight.y) / 2 - cv.height / 2);
        ok.sort((a, b) => d(a) - d(b)); code = ok.length ? clean(ok[0].text) : '';
      } catch (e) { console.error(e); if (id === run) { camOff(); say('條碼辨識載入失敗，請檢查網路後重新整理。', 7000); } return; }
      if (id !== run) return;
      if (!code) { if (++gone > 4) held = ''; }
      else {
        gone = 0;
        if (code === cand) hits++; else { cand = code; hits = 1; }
        // 連續讀到一樣才算；清單裡沒有的，要多確認幾次，避免誤讀
        if (code !== held && hits >= (find(code) ? 2 : 5)) { held = code; scan(code); }
      }
    }
    await new Promise(r => setTimeout(r, 60));
  }
}

// ---- 藍牙條碼機（鍵盤模式） ----
let buf = '', bt = 0;
addEventListener('keydown', e => {
  if ($('p-scan').hidden || $('dlg').open || $('ld').open || e.target.matches('input,select,textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
  const now = performance.now(); if (now - bt > 800) buf = ''; bt = now;
  if (e.key === 'Enter' || e.key === 'Tab') { if (buf.length >= 3) { e.preventDefault(); scan(buf); } buf = ''; }
  else if (e.key.length === 1) { buf += e.key; if (e.key === ' ') e.preventDefault(); }
});

// ---- 結果 ----
const key = s => s.replace(/^(Book|E v|E|R v|R|VD|CD|VC|RC|v)\s*/i, '');
const coll = new Intl.Collator('en', { numeric: false });
const byCall = (a, b) => coll.compare(key(a.call), key(b.call)) || (a.no < b.no ? -1 : 1);
const view = r => { const b = books.get(r.no); return { no: r.no, call: b?.call || '', title: b?.title || '清單裡沒有', z: b?.z, at: r.z, s: r.s, t: r.t, who: r.who }; };
const LISTS = {
  done: ['已盤到', () => [...scans.values()].filter(r => books.get(r.no)?.z === zone && booked(r)).sort((a, b) => b.t - a.t).map(view), '最新的排最前面。'],
  miss: ['還沒盤到', () => [...books.values()].filter(b => b.z === zone && !b.out && !scans.has(b.no)).sort(byCall), '照書架順序排列。找到書就按「找到了」。'],
  wait: ['待歸位', () => [...scans.values()].filter(r => books.get(r.no)?.z === zone && waiting(r)).map(view), '這區的書，在別區找到了。放回來之後，在這一區再刷一次才會入帳。'],
  wrong: ['從這區抽出', () => [...scans.values()].filter(r => r.z === zone && waiting(r) && !unsure(books.get(r.no))).map(view), '在這一區刷到，但屬於別區的書。請送回該區。'],
  label: ['書標待確認', () => [...scans.values()].filter(r => { const b = books.get(r.no); return b && unsure(b) && (b.z === zone || r.z === zone); }).map(view), '這些書的分類號是推估的。看書標按「輸入」。書請留在原位，不用搬。'],
  dmg: ['破損待修', () => [...scans.values()].filter(r => r.s === 3).map(view).filter(x => (x.z || x.at) === zone || x.at === zone), ''],
  none: ['清單裡沒有', () => [...scans.values()].filter(r => !books.has(r.no) && r.z === zone).map(view), '可能是新書，或系統漏掉的書。請用登錄號到系統查。'],
};
function drawList() {
  if (!zone) { $('lnote').textContent = '請先到「選區」選一區。'; return; }
  const s = stats(zone);
  $('n1').textContent = s.all.toLocaleString(); $('n2').textContent = s.got.toLocaleString(); $('n3').textContent = s.miss.toLocaleString(); $('n4').textContent = s.wait.toLocaleString(); $('n5').textContent = s.out.toLocaleString();
  let rows = [];
  $('tabs').replaceChildren(...Object.entries(LISTS).map(([k, [n, f]]) => {
    const r = f(); if (k === tab) rows = r;
    const b = document.createElement('button'); b.textContent = `${n} ${r.length.toLocaleString()}`; b.setAttribute('aria-pressed', k === tab);
    b.onclick = () => { tab = k; shown = 100; drawList(); }; return b;
  }));
  const anyOut = Object.values(counts).some(c => c.out);
  $('lnote').textContent = LISTS[tab][2] + (tab === 'miss' ? (s.out ? `借出中 ${s.out} 冊不列入。` : anyOut ? '' : '借出中的書也會列在這裡，請先對照借閱紀錄。') : '');
  $('list').replaceChildren(...rows.slice(0, shown).map(x => {
    const li = document.createElement('li'), d = document.createElement('div'), sm = document.createElement('small');
    d.textContent = x.title; sm.textContent = `${x.no}　${x.call}` + (tab === 'wrong' || tab === 'wait' ? `　在「${ZN[x.at]}」找到，應該在「${ZN[x.z]}」` : ''); d.append(sm); li.append(d);
    if (tab === 'done') { const w = document.createElement('small'); w.textContent = `${x.who || '沒填名字'}　${when(x.t)}${x.s === 3 ? '　破損待修' : ''}`; d.append(w); }
    if (tab === 'miss') { const b = document.createElement('button'); b.textContent = '找到了'; b.onclick = () => { mark(x.no); drawList(); say(`已記為盤到：${x.title}`); }; li.append(b); }
    if (tab === 'label') { const b = document.createElement('button'); b.textContent = '輸入'; b.onclick = () => askLabel(x.no, false); li.append(b); }
    return li;
  }));
  $('more').hidden = rows.length <= shown;
}
function mark(no) { put({ no, s: 1, t: Date.now(), z: zone, who: me() }); head(); }

// ---- 線上連動 ----
// 每筆紀錄 y=1 代表已送到雲端。取消的紀錄用 s=0 送出去，送到後才從手機刪掉。
let cur = { since: 0, round: '' }, conf = {}, busy = false, timer = 0, lastOk = 0, fails = 0, loading = true;
const outbox = new Map();
const online = () => !!cfg?.url;
function put(r) { r.y = 0; outbox.delete(r.no); scans.set(r.no, r); save(s => s.put(r)); kick(); }
function drop(no) { const r = scans.get(no); scans.delete(no); if (online()) { const d = { ...r, s: 0, t: Date.now(), y: 0 }; outbox.set(no, d); save(s => s.put(d)); kick(); } else save(s => s.delete(no)); }
function setConf(z, on) { const r = { no: '@' + z, s: on ? 1 : 0, t: Date.now(), z, who: me() }; conf[z] = { on, who: r.who, t: r.t }; outbox.set(r.no, r); save(s => s.put(r)); kick(300); }
function kick(ms = 2500) { if (!online()) return badge(); clearTimeout(timer); timer = setTimeout(push, ms); badge(); }
function syncOn() { if (online()) kick(100); else badge(); }
const pending = () => { let n = outbox.size; for (const r of scans.values()) if (!r.y) n++; return n; };
function badge() {
  const n = online() ? pending() : 0, el = $('net'); el.hidden = !online(); $('n-on').hidden = !online(); $('n-off').hidden = online();
  el.textContent = fails > 1 ? `離線中，${n} 筆等待上傳` : n ? `${n} 筆上傳中` : lastOk ? '已同步' : '連線中';
  el.className = fails > 1 ? 'off' : '';
  const s = $('cloud'); s.className = 'note' + (fails ? ' off' : '');
  s.textContent = !online() ? '這支手機沒有連到雲端，只看得到自己盤的。請重新整理網頁。'
    : fails ? '連不到雲端，下面的數字可能不完整。請檢查網路，再按「重新下載」。'
    : loading ? '正在下載雲端紀錄，數字還會增加，請稍等…'
    : `已和雲端同步，${new Date(lastOk).toLocaleTimeString('zh-TW', { hour12: false })}，共 ${scans.size.toLocaleString()} 本紀錄。`;
}
async function push() {
  clearTimeout(timer);
  if (!online() || busy) return; busy = true;
  let more = false;
  try {
    const send = [...outbox.values(), ...[...scans.values()].filter(r => !r.y)].slice(0, 300), sent = send.map(r => [r, r.t]);
    const body = { token: cfg.token, since: cur.since, round: cur.round, push: send.map(r => { const b = books.get(r.no); return { no: r.no, s: r.s, t: r.t, who: r.who, zn: r.z, title: b?.title || '', call: b?.call || '', bn: b ? ZN[b.z] : '' }; }) };
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 45000);
    const j = await fetch(cfg.url, { method: 'POST', body: JSON.stringify(body), signal: ctl.signal }).then(r => r.json()).finally(() => clearTimeout(to));
    if (!j.ok) throw Error(j.err);
    const reset = cur.round && j.round !== cur.round, writes = [], dels = [];
    if (reset) {   // 館員開了新的一輪
      await tx('kv', 'readwrite', k => { k.put([...scans.values()], 'lastRound'); });
      scans.clear(); outbox.clear(); conf = {}; shelf = 0; last = null; await tx('scans', 'readwrite', s => s.clear()); say('館員開始了新的一輪，已重新計算。', 6000);
    } else for (const [r, t] of sent) if (r.t === t) { if (outbox.get(r.no) === r) { outbox.delete(r.no); dels.push(r.no); } else if (scans.get(r.no) === r) { r.y = 1; writes.push(r); } }
    let lab = false;
    for (const [no, s, t, who, z] of j.rows) {
      if (no.startsWith('@L')) { const k = no.slice(2); if (s === 1 && z && !(labels[k]?.t > t)) { if (labels[k]?.c !== z) setBook(k, z); labels[k] = { c: z, t, who }; lab = true; } continue; }
      if (no[0] === '@') { const k = no.slice(1); if (!outbox.has(no) && !(conf[k]?.t > t)) conf[k] = { on: s === 1, who, t }; continue; }
      const o = scans.get(no) || outbox.get(no), zz = newZ(z);
      if (o && s !== 0 && o.t !== t && !wins({ no, z: zz, t }, o)) continue;
      if (o && s === 0 && o.t > t) continue;
      if (s === 0) { if (scans.delete(no)) dels.push(no); }
      else { const n = { no, s, t, z: zz, who, y: 1 }; scans.set(no, n); writes.push(n); }
    }
    if (lab) { await saveLabels(); drawZones(); head(); }
    cur = { since: j.since, round: j.round, n: scans.size }; const back = new Set(writes.map(r => r.no));
    await tx('scans', 'readwrite', s => { dels.forEach(n => back.has(n) || s.delete(n)); writes.forEach(r => scans.get(r.no) === r && s.put(r)); });
    await tx('kv', 'readwrite', k => { k.put(cur, 'cur'); k.put(conf, 'conf'); });
    const first = !lastOk; lastOk = Date.now(); fails = 0; more = j.more || pending() > 0; loading = !!j.more;
    if (j.rows.length || reset || first) { head(); if (!$('p-all').hidden) drawAll(); if (!$('p-list').hidden) drawList(); }
  } catch (e) { fails++; console.warn('sync', e.message); if (e.message === 'token') say('連線設定不對，請通知館員。', 6000); }
  busy = false; badge();
  clearTimeout(timer); if (!document.hidden) timer = setTimeout(push, more && !fails ? 500 : fails ? Math.min(60000, 5000 * fails) : $('p-all').hidden ? 20000 : 10000);
}

// ---- 總覽 ----
$('again').onclick = () => { if (!online()) return location.reload(); cur.since = 0; loading = true; fails = 0; badge(); push(); };
const day = t => new Date(t).toDateString();
function drawAll() {
  const Z = {}, P = {}, today = day(Date.now()); let got = 0, wt = 0;
  for (const r of scans.values()) {
    const b = books.get(r.no), who = r.who || '沒填名字', p = P[who] ||= { n: 0, d: 0, t: 0, z: '' };
    p.n++; if (day(r.t) === today) p.d++; if (r.t > p.t) { p.t = r.t; p.z = r.z; }
    if (b && !booked(r)) wt++;
    else if (b) { got++; const c = Z[b.z] ||= { n: 0, w: {}, t: 0 }; c.n++; c.w[who] = (c.w[who] || 0) + 1; if (r.t > c.t) c.t = r.t; }
  }
  const el = (t, x, c) => { const e = document.createElement(t); if (x != null) e.textContent = x; if (c) e.className = c; return e; };
  $('a1').textContent = books.size.toLocaleString(); const dash = online() && !lastOk && !scans.size; $('a2').textContent = dash ? '…' : got.toLocaleString(); $('a4').textContent = dash ? '…' : wt.toLocaleString(); $('a3').textContent = (books.size ? got / books.size * 100 : 0).toFixed(1) + '%';
  $('people').replaceChildren(...Object.entries(P).sort((a, b) => b[1].t - a[1].t).map(([w, p]) => { const tr = el('tr'); tr.append(el('td', w), el('td', p.d.toLocaleString()), el('td', p.n.toLocaleString()), el('td', `${ZN[p.z] || ''} ${when(p.t)}`)); return tr; }));
  $('zones').replaceChildren(...ZONES.filter(([k]) => counts[k]).map(([k, n]) => {
    const s = stats(k), c = Z[k], cf = conf[k], li = el('li'), d = el('div'), bar = el('span', null, 'zb'), i = el('i'); i.style.width = (s.all ? s.got / s.all * 100 : 0) + '%'; bar.append(i);
    const st = cf?.on ? '已確認' : c ? '盤點中' : '未開始';
    const t = el('b', n); t.append(el('span', st, 'tag ' + (cf?.on ? 'g' : c ? 'y' : '')));
    d.append(t, bar, el('small', `已盤到 ${s.got.toLocaleString()}／${s.all.toLocaleString()}　待歸位 ${s.wait.toLocaleString()}　借出中 ${s.out.toLocaleString()}　還沒盤到 ${s.miss.toLocaleString()}`));
    if (c) d.append(el('small', Object.entries(c.w).sort((a, b) => b[1] - a[1]).map(([w, x]) => `${w} ${x}`).join('、') + `　最後 ${when(c.t)}`));
    if (cf?.on) d.append(el('small', `${cf.who || '館員'} 於 ${when(cf.t)} 確認`));
    const b = el('button', '看明細'); b.onclick = () => { zone = k; tab = 'miss'; head(); page('list'); };
    const ok = el('button', cf?.on ? '取消確認' : '確認完成'); ok.onclick = async () => { if (!me()) return say('請先到「選區」填名字'); if (!cf?.on && (s.miss || s.wait) && !await ask(`「${n}」還有 ${s.miss} 本沒盤到、${s.wait} 本待歸位，仍要標成已確認嗎？`, '確認完成')) return; setConf(k, !cf?.on); drawAll(); };
    const bt = el('span', null, 'bt'); bt.append(b); if (c || cf?.on) bt.append(ok); li.append(d, bt); return li;
  }));
}

// ---- 檔案 ----
let xl;
const needXlsx = () => xl ||= new Promise((ok, no) => { const s = document.createElement('script'); s.src = 'xlsx.js'; s.onload = ok; s.onerror = () => { xl = null; no(Error('Excel 元件載入失敗，請檢查網路')); }; document.head.append(s); });
const stamp = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`; };
function download(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }
const when = t => new Date(t).toLocaleString('zh-TW', { hour12: false });
async function exportXlsx() {
  await needXlsx();
  const wb = XLSX.utils.book_new(), add = (n, h, r) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([h, ...r]), n), s = stats(zone);
  add('摘要', ['項目', '數量'], [['分區', ZN[zone]], ['館藏清單', meta.name], ['應有', s.all], ['已盤到', s.got], ['借出中', s.out], ['待歸位', s.wait], ['還沒盤到', s.miss], ['從這區抽出', LISTS.wrong[1]().length], ['破損待修', LISTS.dmg[1]().length], ['清單裡沒有', LISTS.none[1]().length], ['匯出時間', when(Date.now())]]);
  add('還沒盤到', ['登錄號', '索書號', '書名'], LISTS.miss[1]().map(x => [x.no, x.call, x.title]));
  add('已盤到', ['登錄號', '索書號', '書名', '結果', '時間', '盤點人'], [...scans.values()].filter(booked).map(view).filter(x => x.z === zone).sort(byCall).map(x => [x.no, x.call, x.title, x.s === 3 ? '破損待修' : '正常', when(x.t), x.who || '']));
  for (const [n, k] of [['待歸位', 'wait'], ['從這區抽出', 'wrong']]) add(n, ['登錄號', '索書號', '書名', '應該在', '在哪找到'], LISTS[k][1]().map(x => [x.no, x.call, x.title, ZN[x.z], ZN[x.at]]));
  add('清單裡沒有', ['登錄號', '時間', '盤點人'], LISTS.none[1]().map(x => [x.no, when(x.t), x.who || '']));
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  download(new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `盤點_${ZN[zone].replace(/[^\p{L}\p{N}]+/gu, '')}_${stamp()}.xlsx`);
}
async function share() {
  const name = `盤點備份_${stamp()}.txt`, f = new File([JSON.stringify({ app: 'ntsh-inventory', v: 1, scans: [...scans.values()] })], name, { type: 'text/plain' });
  if (navigator.canShare?.({ files: [f] })) { try { await navigator.share({ files: [f] }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  download(f, name);
}
async function merge(files) {
  let add = 0, upd = 0;
  for (const f of files) {
    const j = JSON.parse(await f.text()); if (j.app !== 'ntsh-inventory' || !Array.isArray(j.scans)) throw Error(`${f.name} 不是盤點備份檔`);
    const batch = [];
    for (const r of j.scans) {
      if (!r || typeof r.no !== 'string' || !ZN[newZ(r.z)] || !(r.t > 0)) continue;
      const n = { no: r.no, s: r.s === 3 ? 3 : 1, t: +r.t, z: newZ(r.z), who: String(r.who || '').slice(0, 20) }, o = scans.get(n.no);
      if (!o) add++; else if (wins(n, o) && (n.s !== o.s || n.z !== o.z)) upd++; else continue;
      scans.set(n.no, n); batch.push(n);
    }
    await save(s => { batch.forEach(n => s.put(n)); });
  }
  kick(); say(`合併完成：新增 ${add} 冊` + (upd ? `，更新 ${upd} 冊` : ''), 5000); head(); drawList();
}
function headerRow(rows) {
  for (let i = 0; i < Math.min(rows.length, 15); i++) { const c = (rows[i] || []).findIndex(v => /登錄號/.test(String(v ?? ''))); if (c >= 0) return [i, c]; }
  throw Error('這個檔案裡找不到「登錄號」欄位');
}
const cellNo = v => { const c = clean(v); return typeof v === 'number' ? c.padStart(7, '0') : c; };
async function fillFile(f) {
  await needXlsx();
  const wb = XLSX.read(await f.arrayBuffer(), { cellStyles: true });
  let n = 0, total = 0;
  for (const sn of wb.SheetNames) {
  const ws = wb.Sheets[sn]; if (!ws['!ref']) continue;
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: true, defval: '' }), off = XLSX.utils.decode_range(ws['!ref']), [h, c] = headerRow(rows);
  for (let i = h + 1; i < rows.length; i++) {
    if (!clean(rows[i][c])) continue; total++;
    const r = scans.get(find(cellNo(rows[i][c])) || cellNo(rows[i][c]).toUpperCase()); if (!r || !booked(r)) continue;
    ws[XLSX.utils.encode_cell({ r: i + off.s.r, c: 8 })] = { t: 'n', v: r.s }; n++;
  }
  if (off.e.c < 8) { off.e.c = 8; ws['!ref'] = XLSX.utils.encode_range(off); }
  }
  if (!n) throw Error('檔案裡沒有任何一本是這支手機盤到的，沒有產生檔案');
  const type = /\.xls$/i.test(f.name) ? 'biff8' : 'xlsx';
  download(new Blob([XLSX.write(wb, { bookType: type, type: 'array', cellStyles: true })]), f.name.replace(/(\.xlsx?)$/i, '_已填結果$1'));
  say(`檔案共 ${total} 冊，已填 ${n} 冊，其餘留白。`, 7000);
}
async function newBooks(f) {
  say('讀取中，檔案大的話要等一下…', 60000); await needXlsx(); await new Promise(r => setTimeout(r, 50));
  const wb = XLSX.read(await f.arrayBuffer()), lines = [], s = v => String(v ?? '').replace(/\s+/g, ' ').trim();
  for (const sn of wb.SheetNames) {
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, defval: '' }); if (!rows.length) continue;
  const [h, c] = headerRow(rows), H = rows[h].map(String), col = re => H.findIndex(x => re.test(x));
  const ti = col(/^書名/), ca = col(/排架號|索書號/), cl = col(/^分類號/), au = col(/^作者號/), st = col(/館藏狀態|狀態/), sp = col(/特藏號/), ty = col(/資料別/), lo = col(/館藏地/), vo = col(/冊次號/), co = col(/複本號/);
  if (ti < 0) throw Error('找不到「書名」欄位');
  for (const r of rows.slice(h + 1)) {
    let no = cellNo(r[c]); if (!no) continue; if (/^0[0-9A-Za-z]\d{6}$/.test(no)) no = no.slice(1);
    const old = books.get(no), call = [(ca >= 0 && s(r[ca])) || [s(r[cl]), s(r[au])].join(' ').trim(), s(r[vo]), s(r[co])].filter(Boolean).join(' ') || old?.call || '';
    lines.push([no, call, s(r[ti]), /視聽/.test(s(r[sp])) || /DVD|光碟|錄影|錄音/.test(s(r[ty])) ? 'A' : '', /外借|借出/.test(s(r[st])) ? '1' : '', /新書/.test(s(r[lo])) ? 'N' : '', ''].join('\t'));
  }
  }
  if (!lines.length) throw Error('檔案裡沒有書');
  const text = lines.join('\n'); await tx('kv', 'readwrite', k => { k.put(text, 'books'); });
  meta = { name: f.name, ver: meta.ver }; await tx('kv', 'readwrite', k => { k.put(meta, 'meta'); }); parseTsv(text); if (!counts[zone]) zone = ''; drawZones(); head(); say(`已更新：${books.size.toLocaleString()} 冊`, 5000);
}

// ---- 介面 ----
let mt;
function say(t, ms = 3000) { $('msg').textContent = t; $('msg').hidden = false; clearTimeout(mt); mt = setTimeout(() => $('msg').hidden = true, ms); }
const ask = (t, yes = '確定') => new Promise(ok => { $('dt').textContent = t; $('dy').textContent = yes; const d = $('dlg'); let a = false; $('dy').onclick = () => { a = true; d.close(); }; $('dn').onclick = () => d.close(); d.onclose = () => ok(a); d.showModal(); });
// 設定頁的管理密碼：防止誤觸用。cfg 裡只有指紋，密碼不寫在程式裡
function lockSet(on) { $('lock').hidden = !on; $('open').hidden = on; $('pin').value = ''; $('pe').textContent = ''; }
$('lock').onsubmit = async e => {
  e.preventDefault(); const v = $('pin').value.normalize('NFKC').trim();
  if (!cfg?.pin) return $('pe').textContent = '還沒讀到最新設定，請連上網路後重新整理。';
  const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cfg.ps + v)))].map(b => b.toString(16).padStart(2, '0')).join('');
  if (h === cfg.pin) { lockSet(false); $('pin').blur(); } else { $('pin').value = ''; $('pe').textContent = '密碼不對，請再試一次。'; }
};
function page(p) {
  if (p === 'scan' && !zone) { say('請先選一區，再按「開始盤點」。'); p = 'start'; }
  for (const x of ['start', 'scan', 'list', 'all', 'set']) $('p-' + x).hidden = x !== p;
  document.querySelectorAll('nav button').forEach(b => b.dataset.p === p ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  if (p !== 'scan') camOff();
  lockSet(true);   // 每次切換頁面，設定都重新上鎖
  if (p === 'list') { shown = 100; drawList(); }
  if (p === 'all') drawAll();
  scrollTo(0, 0);
}
const pick = (id, fn) => $(id).onchange = async e => { const fs = [...e.target.files]; e.target.value = ''; if (!fs.length) return; try { await fn(fs); } catch (x) { console.error(x); say(x instanceof SyntaxError ? '這不是盤點備份檔' : x.message, 7000); } };
document.querySelectorAll('nav button').forEach(b => b.onclick = () => page(b.dataset.p));
$('go').onclick = () => {
  if (!me()) { $('who').focus(); return say('請先填盤點人的名字，大家才知道是誰盤的。'); }
  initSound();
  if (zone !== $('zone').value) { shelf = 0; last = null; show('', '準備好了', '請對準登錄號條碼'); }
  zone = $('zone').value; try { localStorage.zone = zone; localStorage.who = $('who').value; } catch {}
  navigator.storage?.persist?.(); head(); page('scan'); camOn();
};
$('camb').onclick = e => { e.currentTarget.blur(); stream || $('camb').textContent === '關鏡頭' ? camOff() : camOn(); };
let lit = false;
$('torch').onclick = async () => { lit = $('torch').textContent === '開燈'; try { await stream.getVideoTracks()[0].applyConstraints({ advanced: [{ torch: lit }] }); $('torch').textContent = lit ? '關燈' : '開燈'; } catch { say('這支手機不能從網頁開燈'); } $('torch').blur(); };
$('undo').onclick = e => { e.currentTarget.blur(); if (!last) return say('沒有可以取消的'); const n = last; drop(n); last = null; shelf = Math.max(0, shelf - 1); head(); show('', '已取消', books.get(n)?.title || n, n); };
$('dmg').onclick = e => { e.currentTarget.blur(); const r = last && scans.get(last); if (!r) return say('先刷書，再按「破損待修」'); r.s = r.s === 3 ? 1 : 3; r.t = Date.now(); r.y = 0; put(r); show(r.s === 3 ? 'warn' : 'ok', r.s === 3 ? '已記為破損待修' : '改回正常', books.get(last)?.title || last, last); };
$('shelf').onclick = async e => { e.currentTarget.blur(); if (await ask(`這一層刷了 ${shelf} 本。數一下書架，本數一樣嗎？`, '一樣，下一層')) { shelf = 0; head(); tone('done'); } else say('請把這層再刷一次，刷過的不會重複計算。', 5000); };
$('man').onsubmit = e => { e.preventDefault(); if ($('no').value.trim()) scan($('no').value, true); $('no').value = ''; $('no').blur(); };
$('more').onclick = () => { shown += 100; drawList(); };
$('xl').onclick = () => zone ? exportXlsx().catch(x => say(x.message)) : say('請先選一區');
$('share').onclick = () => scans.size ? share() : say('還沒有盤點紀錄');
pick('merge', merge); pick('fill', f => fillFile(f[0])); pick('newbooks', f => newBooks(f[0]));
$('orig').onclick = async () => { const t = await tx('kv', 'readonly', k => k.get('base')); meta = { name: cfg?.name || '內建清單', ver: meta.ver }; await tx('kv', 'readwrite', k => { k.put(t, 'books'); k.put(meta, 'meta'); }); parseTsv(t); drawZones(); head(); say('已換回內建清單'); };
$('gate').onsubmit = async e => {
  e.preventDefault(); $('gb').disabled = true; $('ge').textContent = '開啟中，請稍等…';
  try {
    await unlock($('pw').value); await loadList(); await loadFix();
    $('pw').value = ''; $('ge').textContent = ''; drawZones(); gate(false); page('start'); syncOn();
  } catch (x) { $('ge').textContent = x.message; }
  $('gb').disabled = false;
};
$('wipe').onclick = async () => { if (await ask(`要清除這支手機上 ${scans.size} 筆盤點紀錄嗎？清除後無法復原。`, '清除')) { await save(s => s.clear()); scans.clear(); cur = { since: 0, round: cur.round }; await tx('kv', 'readwrite', k => { k.put(cur, 'cur'); }); shelf = 0; last = null; head(); say('已清除'); } };
document.addEventListener('visibilitychange', () => { if (document.hidden) { camOff(); push(); } else { kick(300); if (akey && books.size) loadFix(); } });
setInterval(() => { if (!document.hidden && akey && books.size) loadFix(); }, 300000);

(async () => {
  page('start');
  try { $('who').value = localStorage.who || ''; } catch {}
  try {
    idb = await openDb();
    for (const r of await tx('scans', 'readonly', s => s.getAll())) { if (r.no[0] !== '@') r.z = newZ(r.z); (r.s === 0 || r.no[0] === '@' ? outbox : scans).set(r.no, r); }
    const text = await tx('kv', 'readonly', k => k.get('books'));
    akey = await tx('kv', 'readonly', k => k.get('key'));
    cur = await tx('kv', 'readonly', k => k.get('cur')) || cur;
    // 手機裡的紀錄比上次同步時少（被清掉或沒存成），就從頭重新下載，不會只顯示 0
    if (!(scans.size >= cur.n)) cur.since = 0;
    for (const [z, c] of Object.entries(await tx('kv', 'readonly', k => k.get('conf')) || {})) conf[z] = c;
    if (!text || !akey) return gate(true);
    cfg = await tx('kv', 'readonly', k => k.get('cfg')) || null;
    meta = await tx('kv', 'readonly', k => k.get('meta')) || meta;
    fix = await tx('kv', 'readonly', k => k.get('fix')) || {}; labels = await tx('kv', 'readonly', k => k.get('labels')) || {};
    const ts = await tx('kv', 'readonly', k => k.get('titles')); if (ts) { titles = ts.m; tver = ts.v; }
    parseTsv(text); gate(false);
    try { const z = newZ(localStorage.zone); zone = counts[z] ? z : ''; } catch {}
    drawZones(); head(); syncOn(); refresh().then(() => syncOn());
  } catch (e) { console.error(e); gate(true); $('ge').textContent = '載入失敗。請檢查網路，並確認不是用無痕視窗，再重新整理。'; }
})();

document.querySelectorAll('[data-s]').forEach(b => b.onclick = async () => { await initSound(); setTimeout(() => tone(b.dataset.s), 80); });
