'use strict';
const $ = id => document.getElementById(id);
const BUILTIN = '115 年 7 月匯入系統的館藏檔';

// ---- 分區：代號 → 名稱 ----
const ZONES = [
  ['0', '0 總類'], ['1', '1 哲學'], ['2', '2 宗教'], ['3', '3 科學'], ['4', '4 應用科學'],
  ['5', '5 社會科學'], ['6', '6 中國史地'], ['7', '7 世界史地'],
  ['80', '80 語言文字'], ['81', '81–84 文學總論、中國文學'], ['855', '855 散文'], ['857', '857 小說'],
  ['85', '85 其他（850–859）'], ['86', '86 日韓、東方文學'], ['87', '87 西洋文學'], ['88', '88–89 其他文學、新聞'],
  ['9', '9 藝術'], ['E', '英文書（E）'], ['R', '參考書（R）'], ['A', '視聽資料（DVD、CD）'], ['N', '沒有分類號'],
];
const ZN = Object.fromEntries(ZONES);
function zoneOf(no, call, av) {
  if (av || /^[VU]\d/i.test(no) || /^(VD|CD|VC|RC|AC|CP|DVD)\b/i.test(call)) return 'A';
  if (/^E\b/.test(call)) return 'E';
  if (/^R\b/.test(call)) return 'R';
  if (/^v\s/.test(call)) return 'N';
  const m = call.match(/(?:^|[^\d.])(\d{3})(?=[.\s\d]|$)/);
  if (!m) return 'N';
  const c = m[1];
  if (c[0] !== '8') return c[0];
  if (c === '855' || c === '857') return c;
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
let meta = { name: BUILTIN };
const scans = new Map(); // 登錄號 → {no, s:1正常|3破損, t:時間, z:在哪一區刷到, who}
let zone = '', shelf = 0, last = null, tab = 'miss', shown = 100;

function parseTsv(text) {
  books = new Map();
  for (const line of text.split('\n')) {
    const [no, call = '', title = '', av = '', out = ''] = line.split('\t');
    if (no) books.set(no, { no, call, title, z: zoneOf(no, call, av === 'A'), out: out === '1' });
  }
  counts = {};
  for (const b of books.values()) { const c = counts[b.z] ||= { all: 0, out: 0 }; c.all++; if (b.out) c.out++; }
}
// 館藏清單以密碼加密（PBKDF2 + AES-GCM）；解開後存在這支手機，之後不用再輸入
async function unlock(pw) {
  const r = await fetch('data.bin'); if (!r.ok) throw Error('下載失敗，請檢查網路');
  const d = new Uint8Array(await r.arrayBuffer());
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '')), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: d.slice(0, 16), iterations: 600000 }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  try { return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: d.slice(16, 28) }, key, d.slice(28))); }
  catch { throw Error('密碼不對，請再試一次'); }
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
function clean(raw) { return String(raw ?? '').normalize('NFKC').replace(/[*\s]/g, ''); }
function find(raw, typed) {
  const c = clean(raw), u = c.toUpperCase();
  const tries = [c, u];
  if (/^0[0-9A-Z]\d{6}$/.test(u)) tries.push(u.slice(1));      // 系統 8 碼 → 書上 7 碼
  if (typed && /^\d{1,6}$/.test(u)) tries.push(u.padStart(7, '0')); // 手動輸入可省略前面的 0
  return tries.find(t => books.has(t)) || null;
}

// ---- 聲音 ----
let ac;
function tone(kind) {
  navigator.vibrate?.(kind === 'ok' ? 60 : [120, 70, 120]);
  if (!ac) return;
  const seq = { ok: [1250], warn: [700, 700], bad: [260, 200] }[kind];
  seq.forEach((f, i) => {
    const o = ac.createOscillator(), g = ac.createGain(), t = ac.currentTime + i * .15;
    o.frequency.value = f; o.type = kind === 'bad' ? 'square' : 'sine';
    g.gain.setValueAtTime(.25, t); g.gain.exponentialRampToValueAtTime(.001, t + .13);
    o.connect(g).connect(ac.destination); o.start(t); o.stop(t + .14);
  });
}
function show(kind, st, title, sub) {
  const el = $('res'), a = document.createElement('span'), b = document.createElement('strong'), c = document.createElement('span');
  a.className = 'st'; a.textContent = st; b.textContent = title; c.className = 'sub'; c.textContent = sub || '';
  el.className = kind; el.replaceChildren(a, b, c);
  if (kind) tone(kind);
}

// ---- 刷一本 ----
function scan(raw, typed) {
  const c = clean(raw);
  if (!c || !zone) return;
  if (/^97[89]\d{10}$/.test(c)) return show('bad', '這是 ISBN', '請刷圖書館貼的登錄號條碼', c);
  if (c.length > 12 || !/^[0-9A-Za-z-]+$/.test(c)) return show('bad', '不是登錄號', c.slice(0, 40), '沒有記錄');
  const no = find(c, typed) || c.toUpperCase(), b = books.get(no), old = scans.get(no);
  if (old) {
    last = null;
    return show('warn', '這本刷過了，不重複計算', b ? b.title : '清單裡沒有這本', `${no}　${b ? b.call : ''}`);
  }
  const rec = { no, s: 1, t: Date.now(), z: zone, who: $('who').value.trim() };
  scans.set(no, rec); save(s => s.put(rec)); last = no; shelf++;
  if (!b) show('bad', '清單裡沒有這本', no, '已記下來。請把書先放旁邊，之後查系統。');
  else if (b.z !== zone && b.z !== 'N') show('warn', '放錯區了，請抽出來', b.title, `${no}　${b.call}　應該在：${ZN[b.z]}`);
  else show('ok', b.out ? '盤到了（系統顯示借出中，請查一下）' : '盤到了', b.title, `${no}　${b.call}`);
  head();
}
function stats(z) {
  let got = 0;
  for (const no of scans.keys()) if (books.get(no)?.z === z) got++;
  const all = counts[z]?.all || 0;
  let out = 0;
  if (counts[z]?.out) for (const b of books.values()) if (b.z === z && b.out && !scans.has(b.no)) out++;
  return { all, got, out, miss: all - got - out };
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
    if (v.videoWidth) {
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
  if ($('p-scan').hidden || $('dlg').open || e.target.matches('input,select,textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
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
  miss: ['還沒盤到', () => [...books.values()].filter(b => b.z === zone && !b.out && !scans.has(b.no)).sort(byCall), '照書架順序排列。找到書就按「找到了」。'],
  wrong: ['放錯區', () => [...scans.values()].map(view).filter(x => x.z && x.z !== 'N' && x.z !== x.at && (x.at === zone || x.z === zone)), '書在，但放錯地方。請歸位。'],
  dmg: ['破損待修', () => [...scans.values()].filter(r => r.s === 3).map(view).filter(x => (x.z || x.at) === zone || x.at === zone), ''],
  none: ['清單裡沒有', () => [...scans.values()].filter(r => !books.has(r.no) && r.z === zone).map(view), '可能是新書，或系統漏掉的書。請用登錄號到系統查。'],
};
function drawList() {
  if (!zone) { $('lnote').textContent = '請先到「選區」選一區。'; return; }
  const s = stats(zone);
  $('n1').textContent = s.all.toLocaleString(); $('n2').textContent = s.got.toLocaleString(); $('n3').textContent = s.miss.toLocaleString();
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
    d.textContent = x.title; sm.textContent = `${x.no}　${x.call}` + (tab === 'wrong' ? `　在「${ZN[x.at]}」找到，應該在「${ZN[x.z]}」` : ''); d.append(sm); li.append(d);
    if (tab === 'miss') { const b = document.createElement('button'); b.textContent = '找到了'; b.onclick = () => { mark(x.no); drawList(); say(`已記為盤到：${x.title}`); }; li.append(b); }
    return li;
  }));
  $('more').hidden = rows.length <= shown;
}
function mark(no) { const r = { no, s: 1, t: Date.now(), z: zone, who: $('who').value.trim() }; scans.set(no, r); save(s => s.put(r)); head(); }

// ---- 檔案 ----
let xl;
const needXlsx = () => xl ||= new Promise((ok, no) => { const s = document.createElement('script'); s.src = 'xlsx.js'; s.onload = ok; s.onerror = () => { xl = null; no(Error('Excel 元件載入失敗，請檢查網路')); }; document.head.append(s); });
const stamp = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`; };
function download(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }
const when = t => new Date(t).toLocaleString('zh-TW', { hour12: false });
async function exportXlsx() {
  await needXlsx();
  const wb = XLSX.utils.book_new(), add = (n, h, r) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([h, ...r]), n), s = stats(zone);
  add('摘要', ['項目', '數量'], [['分區', ZN[zone]], ['館藏清單', meta.name], ['應有', s.all], ['已盤到', s.got], ['借出中', s.out], ['還沒盤到', s.miss], ['放錯區', LISTS.wrong[1]().length], ['破損待修', LISTS.dmg[1]().length], ['清單裡沒有', LISTS.none[1]().length], ['匯出時間', when(Date.now())]]);
  add('還沒盤到', ['登錄號', '索書號', '書名'], LISTS.miss[1]().map(x => [x.no, x.call, x.title]));
  add('已盤到', ['登錄號', '索書號', '書名', '結果', '時間', '盤點人'], [...scans.values()].map(view).filter(x => x.z === zone).sort(byCall).map(x => [x.no, x.call, x.title, x.s === 3 ? '破損待修' : '正常', when(x.t), x.who || '']));
  add('放錯區', ['登錄號', '索書號', '書名', '應該在', '在哪找到'], LISTS.wrong[1]().map(x => [x.no, x.call, x.title, ZN[x.z], ZN[x.at]]));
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
    const put = [];
    for (const r of j.scans) {
      if (!r || typeof r.no !== 'string' || !ZN[r.z] || !(r.t > 0)) continue;
      const n = { no: r.no, s: r.s === 3 ? 3 : 1, t: +r.t, z: r.z, who: String(r.who || '').slice(0, 20) }, o = scans.get(n.no);
      if (!o) add++; else if (n.t > o.t && n.s !== o.s) upd++; else continue;
      scans.set(n.no, n); put.push(n);
    }
    await save(s => { put.forEach(n => s.put(n)); });
  }
  say(`合併完成：新增 ${add} 冊` + (upd ? `，更新 ${upd} 冊` : ''), 5000); head(); drawList();
}
function headerRow(rows) {
  for (let i = 0; i < Math.min(rows.length, 15); i++) { const c = (rows[i] || []).findIndex(v => /登錄號/.test(String(v ?? ''))); if (c >= 0) return [i, c]; }
  throw Error('這個檔案裡找不到「登錄號」欄位');
}
const cellNo = v => { const c = clean(v); return typeof v === 'number' ? c.padStart(7, '0') : c; };
async function fillFile(f) {
  await needXlsx();
  const wb = XLSX.read(await f.arrayBuffer(), { cellStyles: true }), ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: true, defval: '' }), off = XLSX.utils.decode_range(ws['!ref']), [h, c] = headerRow(rows);
  let n = 0, total = 0;
  for (let i = h + 1; i < rows.length; i++) {
    if (!clean(rows[i][c])) continue; total++;
    const r = scans.get(find(cellNo(rows[i][c])) || cellNo(rows[i][c]).toUpperCase()); if (!r) continue;
    ws[XLSX.utils.encode_cell({ r: i + off.s.r, c: 8 })] = { t: 'n', v: r.s }; n++;
  }
  if (off.e.c < 8) { off.e.c = 8; ws['!ref'] = XLSX.utils.encode_range(off); }
  if (!n) throw Error('檔案裡沒有任何一本是這支手機盤到的，沒有產生檔案');
  const type = /\.xls$/i.test(f.name) ? 'biff8' : 'xlsx';
  download(new Blob([XLSX.write(wb, { bookType: type, type: 'array', cellStyles: true })]), f.name.replace(/(\.xlsx?)$/i, '_已填結果$1'));
  say(`檔案共 ${total} 冊，已填 ${n} 冊，其餘留白。`, 7000);
}
async function newBooks(f) {
  say('讀取中，檔案大的話要等一下…', 60000); await needXlsx(); await new Promise(r => setTimeout(r, 50));
  const wb = XLSX.read(await f.arrayBuffer()), rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
  const [h, c] = headerRow(rows), H = rows[h].map(String), col = re => H.findIndex(x => re.test(x));
  const ti = col(/^書名/), ca = col(/排架號|索書號/), cl = col(/^分類號/), au = col(/^作者號/), st = col(/館藏狀態|狀態/), sp = col(/特藏號/), ty = col(/資料別/);
  if (ti < 0) throw Error('找不到「書名」欄位');
  const s = v => String(v ?? '').replace(/\s+/g, ' ').trim(), lines = [];
  for (const r of rows.slice(h + 1)) {
    let no = cellNo(r[c]); if (!no) continue; if (/^0[0-9A-Za-z]\d{6}$/.test(no)) no = no.slice(1);
    const call = (ca >= 0 && s(r[ca])) || [s(r[cl]), s(r[au])].join(' ').trim();
    lines.push([no, call, s(r[ti]), /視聽/.test(s(r[sp])) || /DVD|光碟|錄影|錄音/.test(s(r[ty])) ? 'A' : '', /外借|借出/.test(s(r[st])) ? '1' : ''].join('\t'));
  }
  if (!lines.length) throw Error('檔案裡沒有書');
  const text = lines.join('\n'); await tx('kv', 'readwrite', k => { k.put(text, 'books'); k.put({ name: f.name }, 'meta'); });
  meta = { name: f.name }; parseTsv(text); if (!counts[zone]) zone = ''; drawZones(); head(); say(`已更新：${books.size.toLocaleString()} 冊`, 5000);
}

// ---- 介面 ----
let mt;
function say(t, ms = 3000) { $('msg').textContent = t; $('msg').hidden = false; clearTimeout(mt); mt = setTimeout(() => $('msg').hidden = true, ms); }
const ask = (t, yes = '確定') => new Promise(ok => { $('dt').textContent = t; $('dy').textContent = yes; const d = $('dlg'); let a = false; $('dy').onclick = () => { a = true; d.close(); }; $('dn').onclick = () => d.close(); d.onclose = () => ok(a); d.showModal(); });
function page(p) {
  if (p === 'scan' && !zone) { say('請先選一區，再按「開始盤點」。'); p = 'start'; }
  for (const x of ['start', 'scan', 'list', 'set']) $('p-' + x).hidden = x !== p;
  document.querySelectorAll('nav button').forEach(b => b.dataset.p === p ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  if (p !== 'scan') camOff();
  if (p === 'list') { shown = 100; drawList(); }
  scrollTo(0, 0);
}
const pick = (id, fn) => $(id).onchange = async e => { const fs = [...e.target.files]; e.target.value = ''; if (!fs.length) return; try { await fn(fs); } catch (x) { console.error(x); say(x instanceof SyntaxError ? '這不是盤點備份檔' : x.message, 7000); } };
document.querySelectorAll('nav button').forEach(b => b.onclick = () => page(b.dataset.p));
$('go').onclick = () => {
  ac ||= new (window.AudioContext || window.webkitAudioContext)(); ac.resume();
  if (zone !== $('zone').value) { shelf = 0; last = null; show('', '準備好了', '請對準登錄號條碼'); }
  zone = $('zone').value; try { localStorage.zone = zone; localStorage.who = $('who').value; } catch {}
  navigator.storage?.persist?.(); head(); page('scan'); camOn();
};
$('camb').onclick = e => { e.currentTarget.blur(); stream || $('camb').textContent === '關鏡頭' ? camOff() : camOn(); };
let lit = false;
$('torch').onclick = async () => { lit = $('torch').textContent === '開燈'; try { await stream.getVideoTracks()[0].applyConstraints({ advanced: [{ torch: lit }] }); $('torch').textContent = lit ? '關燈' : '開燈'; } catch { say('這支手機不能從網頁開燈'); } $('torch').blur(); };
$('undo').onclick = e => { e.currentTarget.blur(); if (!last) return say('沒有可以取消的'); const n = last; scans.delete(n); save(s => s.delete(n)); last = null; shelf = Math.max(0, shelf - 1); head(); show('', '已取消', books.get(n)?.title || n, n); };
$('dmg').onclick = e => { e.currentTarget.blur(); const r = last && scans.get(last); if (!r) return say('先刷書，再按「破損待修」'); r.s = r.s === 3 ? 1 : 3; save(s => s.put(r)); show(r.s === 3 ? 'warn' : 'ok', r.s === 3 ? '已記為破損待修' : '改回正常', books.get(last)?.title || last, last); };
$('shelf').onclick = async e => { e.currentTarget.blur(); if (await ask(`這一層刷了 ${shelf} 本。數一下書架，本數一樣嗎？`, '一樣，下一層')) { shelf = 0; head(); } else say('請把這層再刷一次，刷過的不會重複計算。', 5000); };
$('man').onsubmit = e => { e.preventDefault(); if ($('no').value.trim()) scan($('no').value, true); $('no').value = ''; $('no').blur(); };
$('more').onclick = () => { shown += 100; drawList(); };
$('xl').onclick = () => zone ? exportXlsx().catch(x => say(x.message)) : say('請先選一區');
$('share').onclick = () => scans.size ? share() : say('還沒有盤點紀錄');
pick('merge', merge); pick('fill', f => fillFile(f[0])); pick('newbooks', f => newBooks(f[0]));
$('orig').onclick = async () => { const t = await tx('kv', 'readonly', k => k.get('base')); meta = { name: BUILTIN }; await tx('kv', 'readwrite', k => { k.put(t, 'books'); k.put(meta, 'meta'); }); parseTsv(t); drawZones(); head(); say('已換回內建清單'); };
$('gate').onsubmit = async e => {
  e.preventDefault(); $('gb').disabled = true; $('ge').textContent = '開啟中，請稍等…';
  try {
    const t = await unlock($('pw').value);
    await tx('kv', 'readwrite', k => { k.put(t, 'base'); k.put(t, 'books'); k.put(meta, 'meta'); });
    $('pw').value = ''; $('ge').textContent = ''; parseTsv(t); drawZones(); gate(false); page('start');
  } catch (x) { $('ge').textContent = x.message; }
  $('gb').disabled = false;
};
$('wipe').onclick = async () => { if (await ask(`要清除這支手機上 ${scans.size} 筆盤點紀錄嗎？清除後無法復原。`, '清除')) { await save(s => s.clear()); scans.clear(); shelf = 0; last = null; head(); say('已清除'); } };
document.addEventListener('visibilitychange', () => { if (document.hidden) camOff(); });

(async () => {
  page('start');
  try { $('who').value = localStorage.who || ''; } catch {}
  try {
    idb = await openDb();
    for (const r of await tx('scans', 'readonly', s => s.getAll())) scans.set(r.no, r);
    const text = await tx('kv', 'readonly', k => k.get('books'));
    if (!text) return gate(true);
    meta = await tx('kv', 'readonly', k => k.get('meta')) || meta;
    parseTsv(text); gate(false);
    try { zone = counts[localStorage.zone] ? localStorage.zone : ''; } catch {}
    drawZones(); head();
  } catch (e) { console.error(e); gate(true); $('ge').textContent = '載入失敗。請檢查網路，並確認不是用無痕視窗，再重新整理。'; }
})();
