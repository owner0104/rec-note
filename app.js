/* REC NOTE v5 — 外部AIなし：iPhone標準の音声認識でリアルタイム文字起こし ＋ 端末内で議事録を自動整理 */
const DB = 'rec-note-db', STORE = 'recordings';
let db, recorder, chunks = [], startedAt = 0, elapsed = 0, tick = null, selected = null, stream = null, wakeLock = null;
let rec = null, recActive = false, lines = [], interim = '', audioFrom = 0;
const $ = id => document.getElementById(id);
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

/* ---------- IndexedDB ---------- */
function openDB() { return new Promise((res, rej) => { const r = indexedDB.open(DB, 1); r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' }); r.onsuccess = () => { db = r.result; res(db); }; r.onerror = () => rej(r.error); }); }
function tx(mode = 'readonly') { return db.transaction(STORE, mode).objectStore(STORE); }
function allRaw() { return new Promise((res, rej) => { const r = tx().getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function all() { return (await allRaw()).filter(x => !x.kind).sort((a, b) => b.created - a.created); } // 自動保存の途中データは一覧に出さない
function put(item) { return new Promise((res, rej) => { const r = tx('readwrite').put(item); r.onsuccess = res; r.onerror = () => rej(r.error); }); }
function get(id) { return new Promise((res, rej) => { const r = tx().get(id); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
function del(id) { return new Promise((res, rej) => { const r = tx('readwrite').delete(id); r.onsuccess = res; r.onerror = () => rej(r.error); }); }

function nowSec() { return elapsed + (startedAt ? (Date.now() - startedAt) / 1000 : 0); }
function fmt(s) { s = Math.max(0, Math.floor(s || 0)); return [Math.floor(s / 3600), Math.floor(s % 3600 / 60), s % 60].map(n => String(n).padStart(2, '0')).join(':'); }
function mmss(s) { s = Math.floor(s); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; }
function setTime() { $('timer').textContent = fmt(nowSec()); }
function safe(s) { return s.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60); }
function download(blob, name) { const a = document.createElement('a'); const url = URL.createObjectURL(blob); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1500); }
function extOf(type) { return /aac/.test(type) ? 'aac' : /mp4|m4a/.test(type) ? 'm4a' : /wav/.test(type) ? 'wav' : 'webm'; }

/* ---------- 一覧 ---------- */
async function render() {
  const items = await all();
  $('count').textContent = `${items.length} 件`;
  const root = $('records'); root.innerHTML = '';
  const q = ($('searchRecords').value || '').trim().toLowerCase();
  const filtered = items.filter(x => (x.title + ' ' + (x.transcript || '') + ' ' + (x.minutes || '')).toLowerCase().includes(q));
  if (!filtered.length) { root.innerHTML = items.length ? '<div class="empty">検索結果がありません。</div>' : '<div class="empty">まだ録音はありません。<br>最初の録音を始めましょう。</div>'; return; }
  for (const item of filtered) {
    const div = document.createElement('div'); div.className = 'record';
    const info = document.createElement('div');
    const b = document.createElement('b'); b.textContent = item.title;
    const sm = document.createElement('small');
    const tag = item.minutes ? '議事録あり' : item.transcript ? '文字起こしあり' : 'テキストなし';
    sm.textContent = `${new Date(item.created).toLocaleString('ja-JP')} ・ ${fmt(item.duration)} ・ ${tag}`;
    info.append(b, sm);
    const actions = document.createElement('div');
    const open = document.createElement('button'); open.className = 'open'; open.textContent = '開く'; open.onclick = () => showDetail(item.id);
    const remove = document.createElement('button'); remove.textContent = '削除';
    remove.onclick = async () => { if (confirm('この録音を削除しますか？')) { await del(item.id); if (selected === item.id) $('detail').classList.add('hidden'); render(); } };
    if (item.restored) { const cont = document.createElement('button'); cont.className = 'contsmall'; cont.textContent = '● 続き'; cont.onclick = () => continueRecording(item.id); actions.append(cont); }
    actions.append(open, remove); div.append(info, actions); root.append(div);
  }
}

/* ---------- リアルタイム文字起こし（iPhone標準の音声認識） ---------- */
// iPhoneは認識が数秒〜1分で切れるため、録音中は自動で再開する。
// 失敗が続く場合は間隔を空け、5回続いたら止めて理由を表示する（画面が固まるのを防ぐ）。
let srFails = 0, srGotResult = false, srTimer = null;
const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const STANDALONE = window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const SR_ERR = { 'not-allowed': '音声認識が許可されていません（設定 → Safari → マイク／音声認識を確認）', 'service-not-allowed': 'この起動方法では音声認識が使えません。Safariで開いてください', 'audio-capture': 'マイクを音声認識に使えませんでした。「音声を保存」をオフにして試してください', 'network': '通信エラーで音声認識が止まりました。電波を確認してください', 'no-speech': '声が聞き取れませんでした', 'aborted': '音声認識が中断されました' };
function esc(s) { return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function srInfo(msg, warn = false) { const el = $('liveState'); el.textContent = msg; el.classList.toggle('warn', warn); }
function liveRender() {
  const box = $('live');
  const last = lines.slice(-6).map(l => `<p><time>${mmss(l.t)}</time>${esc(l.text)}</p>`).join('');
  box.innerHTML = (last + (interim ? `<p class="interim"><time>…</time>${esc(interim)}</p>` : '')) || '<p class="ph">話し始めると、ここに文字が出ます。</p>';
  box.scrollTop = box.scrollHeight;
}
function makeRec() {
  const r = new SR();
  r.lang = 'ja-JP'; r.interimResults = true;
  r.continuous = !IOS; // iPhoneは連続モードが不安定なため、1発話ごとに区切って自動再開
  r.onstart = () => { srInfo('文字起こし中'); };
  r.onresult = e => {
    srFails = 0; srGotResult = true; interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const res = e.results[i], text = res[0].transcript.trim();
      if (res.isFinal) { if (text) lines.push({ t: Math.max(sessionStart, nowSec() - 3), text: applyFixes(text) }); }
      else interim += applyFixes(text);
    }
    liveRender();
  };
  r.onerror = e => {
    if (e.error === 'no-speech' || e.error === 'aborted') return; // 無音は正常
    srFails++;
    srInfo(e.error === 'audio-capture' && !$('saveAudio').checked ? 'マイクを音声認識に使えませんでした。他のアプリがマイクを使っていないか確認し、Safariで開いて試してください' : (SR_ERR[e.error] || ('音声認識エラー：' + e.error)), true);
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') recActive = false;
  };
  r.onend = () => {
    if (interim) { lines.push({ t: nowSec(), text: interim }); interim = ''; liveRender(); }
    if (!recActive) return;
    if (!srGotResult) srFails++;
    srGotResult = false;
    if (srFails >= 6) { recActive = false; srInfo($('liveState').classList.contains('warn') ? $('liveState').textContent + '（文字起こしを停止しました）' : '文字起こしが開始できませんでした。「音声を保存」をオフにするか、Safariで開いて試してください', true); return; }
    const wait = Math.min(300 * 2 ** Math.max(0, srFails - 1), 4000);
    clearTimeout(srTimer); srTimer = setTimeout(() => { if (recActive) { try { boostTrack ? r.start(boostTrack) : r.start(); } catch (e) { try { r.start(); } catch (e2) {} } } }, wait); // 再開時は音量を持ち上げた音を渡す（iOSが対応していれば有効）
  };
  return r;
}
function startRecognition() { // 必ずボタンを押した直後（同期処理内）に呼ぶ：iPhoneの制約
  if (!SR) return;
  srFails = 0; srGotResult = false; recActive = true;
  rec = makeRec();
  srInfo('文字起こしを準備中…');
  try { rec.start(); } catch (e) { srInfo('音声認識を開始できませんでした：' + e.message, true); recActive = false; }
}
function stopRecognition() { recActive = false; clearTimeout(srTimer); try { rec && rec.stop(); } catch (e) {} }

/* ---------- 録音 ---------- */
async function lockScreenAwake() { try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {} }
function releaseWake() { try { wakeLock && wakeLock.release().catch(() => {}); } catch (e) {} wakeLock = null; }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && ($('stopBtn').disabled === false || aiRunning)) lockScreenAwake(); });
function savePrefs() { try { localStorage.setItem('rec-note-mode', JSON.stringify({ a: $('saveAudio').checked, t: $('liveText').checked, g: $('autoGemini').checked })); } catch (e) {} }
function loadPrefs() {
  let p = null; try { p = JSON.parse(localStorage.getItem('rec-note-mode')); } catch (e) {}
    if (!p) p = { a: true, t: !!SR };
  $('saveAudio').checked = p.a; $('liveText').checked = p.t && !!SR; $('autoGemini').checked = p.g !== false;
}
function setRecordingUI(on) {
  $('recordBtn').disabled = on; $('pauseBtn').disabled = !on; $('stopBtn').disabled = !on;
  $('liveText').disabled = !SR; // 録音中もオン・オフを切り替えられる
  $('status').classList.toggle('live', on); $('meter').classList.toggle('active', on);
  if (!on) $('pauseBtn').textContent = '一時停止';
}

let boostCtx = null, boostTrack = null;
let contTarget = null, sessionStart = 0; // 続きを録音する元の記録／この録音の開始時刻（秒）
// 録音中の音声認識に渡す「小さな声を持ち上げた音」を作る（コンプレッサー＋増幅）
function buildLiveBoost(stream) {
  try {
    if (!boostCtx) return;
    const src = boostCtx.createMediaStreamSource(stream);
    const comp = boostCtx.createDynamicsCompressor();
    comp.threshold.value = -50; comp.knee.value = 30; comp.ratio.value = 12; comp.attack.value = 0.003; comp.release.value = 0.25;
    const gain = boostCtx.createGain(); gain.gain.value = 4;
    const dest = boostCtx.createMediaStreamDestination();
    src.connect(comp); comp.connect(gain); gain.connect(dest);
    boostTrack = dest.stream.getAudioTracks()[0] || null;
  } catch (e) { boostTrack = null; }
}
function closeLiveBoost() { try { boostCtx && boostCtx.close(); } catch (e) {} boostCtx = null; boostTrack = null; }
function start() {
  const wantAudio = $('saveAudio').checked, wantText = $('liveText').checked && !!SR;
  if (!wantAudio && !wantText) { alert('「音声を保存」か「同時に文字起こし」のどちらかをオンにしてください。'); return; }
  lines = []; interim = ''; elapsed = contTarget ? contTarget.duration || 0 : 0; recorder = null; stream = null; chunks = []; audioFrom = elapsed; sessionStart = elapsed; // 続き録音なら時刻も続きから
  // 1) 文字起こしはタップ直後に開始（iPhoneはタップ操作の中でないと開始できない）
  try { const AC = window.AudioContext || window.webkitAudioContext; boostCtx = new AC(); boostCtx.resume && boostCtx.resume(); } catch (e) { boostCtx = null; }
  if (wantText) startRecognition(); else srInfo('');
  // 2) 画面を録音中にする（ここで先に切り替え、ボタンが必ず効くようにする）
  startedAt = Date.now();
  $('live').classList.toggle('hidden', !SR); liveRender();
  $('status').textContent = '録音中'; setRecordingUI(true);
  clearInterval(tick); tick = setInterval(setTime, 250);
  startDraft();
  lockScreenAwake();
  // 3) 音声の保存は後から開始（失敗しても文字起こしは続ける）
  if (wantAudio) startAudio();
}
async function startAudio() {
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { autoGainControl: true, echoCancellation: true, noiseSuppression: false } }); // 小さな声を消さないよう雑音除去はオフ、自動音量はオン
    if ($('stopBtn').disabled) { stream.getTracks().forEach(t => t.stop()); return; } // 開始前に終了された
    const mt = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find(t => window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t));
    recorder = mt ? new MediaRecorder(stream, { mimeType: mt }) : new MediaRecorder(stream);
    recorder.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
    recorder.start(1000);
    buildLiveBoost(stream);
    if ($('pauseBtn').textContent === '再開') recorder.pause();
  } catch (e) { recorder = null; alert('音声の保存を開始できませんでした（文字起こしは続けます）。\n' + e.message); }
}
function pause() {
  try {
    const paused = $('pauseBtn').textContent === '再開';
    if (!paused) {
      try { if (recorder && recorder.state === 'recording') recorder.pause(); } catch (e) {}
      stopRecognition(); elapsed = nowSec(); startedAt = 0;
      $('pauseBtn').textContent = '再開'; $('status').textContent = '一時停止'; $('meter').classList.remove('active'); srInfo('一時停止中');
    } else {
      if ($('liveText').checked && SR) startRecognition();
      try { if ($('saveAudio').checked) { if (recorder && recorder.state === 'paused') recorder.resume(); else if (!recorder) { audioFrom = nowSec(); startAudio(); } } } catch (e) {}
      startedAt = Date.now(); $('pauseBtn').textContent = '一時停止'; $('status').textContent = '録音中'; $('meter').classList.add('active');
    }
    setTime();
  } catch (e) { alert('一時停止でエラーが起きました：' + e.message); }
}
function stopRecorder() {
  return new Promise(res => {
    if (!recorder || recorder.state === 'inactive') return res(chunks.length ? new Blob(chunks, { type: (recorder && recorder.mimeType) || 'audio/mp4' }) : null);
    const done = () => res(chunks.length ? new Blob(chunks, { type: recorder.mimeType || 'audio/mp4' }) : null);
    const timer = setTimeout(done, 3000); // iPhoneで終了通知が来ない場合の保険
    recorder.onstop = () => { clearTimeout(timer); done(); };
    try { recorder.stop(); } catch (e) { clearTimeout(timer); done(); }
  });
}
async function stop() {
  elapsed = nowSec(); startedAt = 0;
  stopRecognition(); clearInterval(tick); clearInterval(autosaveTimer); releaseWake(); closeLiveBoost();
  setRecordingUI(false); $('status').textContent = '保存中…'; srInfo('');
  try {
    const audio = await stopRecorder();
    if (stream) stream.getTracks().forEach(t => t.stop());
    await new Promise(r => setTimeout(r, 500)); // 認識の最後の結果を待つ
    if (interim) { lines.push({ t: elapsed, text: interim }); interim = ''; }
    const transcript = lines.map(l => `[${mmss(l.t)}] ${l.text}`).join('\n');
    const title = $('recordTitle').value.trim() || `録音 ${new Date().toLocaleString('ja-JP')}`;
    closeLiveBoost();
    let item;
    if (contTarget) { item = await appendTo(contTarget.id, audio, transcript, elapsed); }
    else { item = { id: crypto.randomUUID(), title, created: Date.now(), duration: Math.round(elapsed), audio, audioFrom: audio ? Math.round(audioFrom) : 0, liveTranscript: transcript, transcript }; await put(item); }
    setContinue(null);
    await finishDraft(); // 正常に保存できたので自動保存の途中データは消す
    elapsed = 0; setTime(); $('live').classList.add('hidden');
    $('status').textContent = '保存済み'; $('recordTitle').value = '';
    await render(); await showDetail(item.id);
    // 録音後にGeminiで小さな声まで拾い直す（APIキー登録済み・音声あり・設定オンのとき）
    if (item.audio && !item.audioFrom && $('autoGemini').checked && gmSettings().apiKey) gmTranscribe({ auto: true });
  } catch (e) { $('status').textContent = '保存エラー'; alert('保存でエラーが起きました。自動保存されたところまでは、次に開いたとき復元できます。\n' + e.message); }
}

/* ---------- 復元後の「続けて録音」 ---------- */
async function continueRecording(id) {
  if (!$('stopBtn').disabled) return alert('録音中です。いまの録音を終了してから押してください。');
  const it = await get(id); if (!it) return;
  $('restoredCard').classList.add('hidden');
  setContinue(it);
  document.querySelector('.recorder').scrollIntoView({ behavior: 'smooth', block: 'start' });
  start(); // タップした流れのまま録音を開始（iPhoneの音声認識の制約）
}
function showRestored(it, msg) {
  $('restoredMsg').textContent = `${msg}「${it.title}」（${fmt(it.duration)}まで）`;
  $('restoredCard').dataset.id = it.id;
  $('restoredCard').classList.remove('hidden');
  setTimeout(() => $('restoredCard').scrollIntoView({ behavior: 'smooth', block: 'start' }), 300);
}

/* ---------- 続きから録音 ---------- */
// 元の記録に、音声と文字起こしを継ぎ足す（時刻は続きから）
async function appendTo(id, audio, transcript, totalSec) {
  const base = await get(id); if (!base) throw new Error('続きを録音する元の記録が見つかりません。');
  let joined = base.audio, note = '';
  if (audio) {
    try { joined = await joinAudio(base.audio, audio); }
    catch (e) { // つなげない形式のときは、続きを別の記録として残す
      const extra = { id: crypto.randomUUID(), title: base.title + '（続き）', created: Date.now(), duration: Math.round(totalSec), audio, audioFrom: Math.round(base.duration || 0), liveTranscript: transcript, transcript };
      await put(extra); note = '音声をつなげられない形式だったため、続きの音声は「（続き）」として別に保存しました。';
    }
  }
  const add = s0 => [s0 || '', transcript].filter(Boolean).join('\n');
  const item = Object.assign(base, { audio: joined, duration: Math.round(Math.max(totalSec, base.duration || 0)), transcript: add(base.transcript), liveTranscript: add(base.liveTranscript), gmFile: null, gmSegs: null, gmPart: null });
  if (base.minutes) item.minutesStale = true;
  item.restored = false;
  await put(item);
  if (note) alert(note);
  return item;
}
function setContinue(item) {
  contTarget = item ? { id: item.id, title: item.title, duration: item.duration || 0 } : null;
  $('contBanner').classList.toggle('hidden', !item);
  if (item) { $('contText').textContent = `「${item.title}」の続きを録音します（${fmt(item.duration)}から）`; $('recordTitle').value = item.title; $('recordTitle').disabled = true; elapsed = item.duration || 0; setTime(); elapsed = 0; }
  else { $('recordTitle').disabled = false; }
}

/* ---------- 録音中の自動保存（1分ごと＋画面を離れたとき） ---------- */
// 録音データを1分ぶんずつ端末に書き込んでおき、Safariが落ちても次に開いたとき復元できるようにする。
let draftId = null, draftCreated = 0, savedChunks = 0, partNo = 0, autosaveTimer = null, autosaving = false;
function startDraft() {
  draftId = 'draft-' + crypto.randomUUID(); draftCreated = Date.now(); savedChunks = 0; partNo = 0;
  clearInterval(autosaveTimer); autosaveTimer = setInterval(autosave, 60000);
}
async function autosave() {
  if (!draftId || autosaving) return; autosaving = true;
  try {
    const fresh = chunks.slice(savedChunks);
    if (fresh.length) {
      await put({ id: `${draftId}-part-${String(partNo).padStart(5, '0')}`, kind: 'part', draft: draftId, n: partNo, blob: new Blob(fresh, { type: (recorder && recorder.mimeType) || 'audio/mp4' }) });
      partNo++; savedChunks += fresh.length;
    }
    await put({ id: draftId, kind: 'draft', title: $('recordTitle').value.trim() || `録音 ${new Date(draftCreated).toLocaleString('ja-JP')}`, created: draftCreated, duration: Math.round(nowSec()), lines: lines.slice(), audioFrom: Math.round(audioFrom), parts: partNo, savedAt: Date.now(), continueOf: contTarget ? contTarget.id : null });
    srInfo($('liveState').classList.contains('warn') ? $('liveState').textContent : `自動保存 ${new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}`);
  } catch (e) {} finally { autosaving = false; }
}
async function removeDraft(id) {
  const keys = await new Promise(res => { const r = tx().getAllKeys(); r.onsuccess = () => res(r.result); r.onerror = () => res([]); });
  for (const k of keys) if (k === id || String(k).startsWith(id + '-part-')) await del(k);
}
async function finishDraft() { clearInterval(autosaveTimer); autosaveTimer = null; const id = draftId; draftId = null; if (id) await removeDraft(id); }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') autosave(); });
window.addEventListener('pagehide', () => autosave());
// 起動時：途中で終わった録音があれば復元
async function recoverDrafts() {
  const raw = await allRaw();
  for (const d of raw.filter(x => x.kind === 'draft')) {
    const parts = raw.filter(x => x.kind === 'part' && x.draft === d.id).sort((a, b) => a.n - b.n);
    const min = Math.max(1, Math.round((d.duration || 0) / 60));
    if (confirm(`前回の録音「${d.title}」（約${min}分）が、保存されないまま終わっています。\n自動保存されたところまで復元しますか？`)) {
      const audio = parts.length ? new Blob(parts.map(p => p.blob), { type: parts[0].blob.type || 'audio/mp4' }) : null;
      const transcript = (d.lines || []).map(l => `[${mmss(l.t)}] ${l.text}`).join('\n');
      if (d.continueOf && await get(d.continueOf)) { // 続き録音の途中だった場合は、元の記録に継ぎ足す
        const it = await appendTo(d.continueOf, audio, transcript, d.duration || 0);
        await removeDraft(d.id);
        showRestored(it, '続きの録音を、元の記録に継ぎ足して復元しました。');
      } else {
        const it = { id: crypto.randomUUID(), restored: true, title: d.title + '（復元）', created: d.created, duration: d.duration || 0, audio, audioFrom: d.audioFrom || 0, liveTranscript: transcript, transcript }; await put(it);
        await removeDraft(d.id);
        showRestored(it, '自動保存されたところまで復元しました。');
      }
    } else if (confirm('復元しない場合、この途中の録音は削除します。削除してよろしいですか？\n（「キャンセル」で次回また確認します）')) await removeDraft(d.id);
  }
}

/* ---------- まとめてバックアップ・復元 ---------- */
// 形式：先頭8バイト「RECNOTE1」＋4バイトの見出し長＋見出し（JSON）＋音声データを順に連結した1ファイル
const BK_MAGIC = 'RECNOTE1', BK_KEY = 'rec-note-lastbackup';
let bkFile = null;
function lastBackup() { try { return +localStorage.getItem(BK_KEY) || 0; } catch (e) { return 0; } }
async function renderBackupState() {
  const t = lastBackup(), n = (await all()).length, el = $('backupState');
  if (!t) { el.textContent = n ? '未実施' : '—'; el.classList.toggle('warnpill', n > 0); return; }
  const days = Math.floor((Date.now() - t) / 864e5);
  el.textContent = days === 0 ? '今日' : `${days}日前`;
  el.classList.toggle('warnpill', days >= 5 && n > 0);
}
async function makeBackup() {
  const items = await all();
  if (!items.length) return alert('バックアップする録音がありません。');
  const withAudio = $('bkAudio').checked, metas = [], blobs = []; let off = 0, audioBytes = 0;
  for (const it of items) {
    const m = Object.assign({}, it); delete m.audio; delete m.gmFile; delete m.gmSegs; delete m.gmPart;
    if (withAudio && it.audio) { m.audioRef = { offset: off, size: it.audio.size, type: it.audio.type }; blobs.push(it.audio); off += it.audio.size; audioBytes += it.audio.size; }
    metas.push(m);
  }
  const head = new TextEncoder().encode(JSON.stringify({ app: 'REC NOTE', format: 1, exported: Date.now(), items: metas }));
  const len = new Uint8Array(4); new DataView(len.buffer).setUint32(0, head.length);
  const d = new Date(), stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  bkFile = new File([new TextEncoder().encode(BK_MAGIC), len, head, ...blobs], `RECNOTE_backup_${stamp}.recnote`, { type: 'application/octet-stream' });
  $('bkInfo').textContent = `${items.length}件（${withAudio ? '音声あり' : '文字のみ'}・${(bkFile.size / 1048576).toFixed(1)}MB）のバックアップを用意しました。下のボタンで「"ファイル"に保存」→「iCloud Drive」を選んでください。`;
  $('bkReady').classList.remove('hidden');
}
async function saveBackup() {
  if (!bkFile) return;
  try {
    if (navigator.canShare && navigator.canShare({ files: [bkFile] })) await navigator.share({ files: [bkFile], title: 'REC NOTE バックアップ' });
    else download(bkFile, bkFile.name);
    try { localStorage.setItem(BK_KEY, String(Date.now())); } catch (e) {}
    $('bkReady').classList.add('hidden'); bkFile = null; renderBackupState();
  } catch (e) { if (e.name !== 'AbortError') { download(bkFile, bkFile.name); try { localStorage.setItem(BK_KEY, String(Date.now())); } catch (e2) {} renderBackupState(); } }
}
async function restoreBackup(file) {
  if (!file) return;
  try {
    const top = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    if (new TextDecoder().decode(top.subarray(0, 8)) !== BK_MAGIC) throw new Error('REC NOTEのバックアップファイルではありません。');
    const len = new DataView(top.buffer).getUint32(8), base = 12 + len;
    const head = JSON.parse(await file.slice(12, base).text());
    let added = 0, skipped = 0;
    for (const m of head.items || []) {
      if (await get(m.id)) { skipped++; continue; }
      const it = Object.assign({}, m); delete it.audioRef;
      if (m.audioRef) it.audio = new Blob([await file.slice(base + m.audioRef.offset, base + m.audioRef.offset + m.audioRef.size).arrayBuffer()], { type: m.audioRef.type || 'audio/mp4' });
      await put(it); added++;
    }
    await render(); renderBackupState();
    alert(`復元しました。追加 ${added}件${skipped ? `、すでにあるためスキップ ${skipped}件` : ''}`);
  } catch (e) { alert('復元できませんでした：' + e.message); }
}

/* ---------- 詳細 ---------- */
async function showDetail(id) {
  selected = id; const item = await get(id); if (!item) return;
  $('detailTitle').textContent = item.title;
  $('transcript').value = item.transcript || ''; $('speakerMap').value = item.speakerMap || ''; $('minutes').value = item.minutes || '';
  if ($('player').src) URL.revokeObjectURL($('player').src);
  if (item.audio) { $('player').src = URL.createObjectURL(item.audio); $('player').classList.remove('hidden'); $('exportAudio').disabled = false; }
  else { $('player').removeAttribute('src'); $('player').classList.add('hidden'); $('exportAudio').disabled = true; }
  $('audioNote').textContent = item.audio ? (item.audioFrom ? `※音声は録音開始から ${mmss(item.audioFrom)} の時点から保存されています（文字起こしの時刻とずれます）。` : '') : '音声は保存されていません（文字起こしのみ）。';
  $('minutesStale').classList.toggle('hidden', !item.minutesStale);
  $('restoreLive').classList.toggle('hidden', !(item.liveTranscript && item.liveTranscript !== item.transcript));
  setProgress('', 'done'); $('gmTranscribe').disabled = $('gmAll').disabled = !item.audio;
  $('detail').classList.remove('hidden'); $('detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
async function saveCurrent(fields) { const item = await get(selected); Object.assign(item, fields); await put(item); await render(); return item; }

/* ---------- 議事録の自動整理（端末内・ルールベース） ---------- */
const RULES = {
  decide: /決定|決まり|決めま|確定|承認|採用|それでいきましょう|でいきましょう|で進め|で進行|でお願いします|でオッケー|でOK|で了解|了承/,
  todo: /お願いします|お願いできますか|お願いいたします|対応します|やっておきます|送ります|お送りします|送付|提出|準備します|手配|作成します|用意します|調べておきます|確認しておきます|確認します|ご連絡します|連絡します|までに|宿題|持ち帰/,
  open: /検討|要確認|未定|わからない|分からない|どうしますか|どうしましょう|でしょうか|ですかね|か？|かどうか|保留|持ち帰って|相談して|決まっていない/,
  sched: /\d+\s*月|\d+\s*日|来週|今週|再来週|来月|今月|次回|月曜|火曜|水曜|木曜|金曜|土曜|日曜|午前|午後|\d+\s*時|日程|スケジュール|工期|着工|竣工|引き渡し|引越/,
  num: /\d[\d,.]*\s*(万|千|億|円|㎡|平米|坪|席|名|人|台|脚|枚|%|パーセント|ミリ|mm|センチ|cm|メートル|m|階|フロア|部屋|室|か月|ヶ月|週間)/
};
const STOP = new Set('こと もの ところ ため よう これ それ あれ ここ そこ はい ええ あの えー えっと そう ちょっと 感じ 本当 一応 今日 大丈夫 ありがとう よろしく 思い 思って 自分 皆さん 確認 お願い'.split(' '));
function sentences(text) {
  return text.split('\n').map(l => l.replace(/^\[\d+:\d+\]\s*/, '').trim()).filter(Boolean)
    .flatMap(l => l.split(/(?<=[。！？!?])/)).map(s => s.trim()).filter(s => s.length >= 4);
}
function keywords(text, n = 8) {
  const freq = {};
  (text.match(/[一-龠々]{2,}|[ァ-ヶー]{3,}|[A-Za-z]{2,}/g) || []).forEach(w => { if (!STOP.has(w)) freq[w] = (freq[w] || 0) + 1; });
  return Object.entries(freq).filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]).slice(0, n).map(([w]) => w);
}
function pick(ss, re, used, max = 10) { const out = []; for (const s of ss) { if (out.length >= max) break; if (re.test(s) && !used.has(s)) { out.push(s); used.add(s); } } return out; }
function bullet(arr, empty = '・（該当なし）') { return arr.length ? arr.map(s => '・' + s).join('\n') : empty; }

async function autoMinutes() {
  const text = $('transcript').value.trim();
  if (!text) { alert('文字起こしがありません。録音時に「同時に文字起こし」をオンにするか、テキストを貼り付けてください。'); return; }
  if ($('minutes').value.trim() && !confirm('現在の議事録を上書きします。よろしいですか？')) return;
  const item = await get(selected), ss = sentences(text), used = new Set();
  const decide = pick(ss, RULES.decide, used), todo = pick(ss, RULES.todo, used), open = pick(ss, RULES.open, used);
  const sched = pick(ss, RULES.sched, new Set(), 8), num = pick(ss, RULES.num, new Set(), 10);
  const kw = keywords(text);
  $('minutes').value =
`【議事録】
件名：${item.title}
日時：${new Date(item.created).toLocaleString('ja-JP')}（${fmt(item.duration)}）
参加者：${$('speakerMap').value.trim() || '（記入）'}

■ 主な話題
${kw.length ? kw.join('、') : '（記入）'}

■ 要旨
（上の話題と下の抜き出しを見て、2〜3行で記入）

■ 決定事項
${bullet(decide)}

■ TODO（担当・期限を追記）
${bullet(todo)}

■ 未決事項・確認事項
${bullet(open)}

■ 日程に関する発言
${bullet(sched)}

■ 数値・条件に関する発言
${bullet(num)}

※この議事録は発言の中の言葉をもとに自動で抜き出した下書きです。内容を確認して整えてから共有してください。`;
  await saveCurrent({ transcript: $('transcript').value, speakerMap: $('speakerMap').value, minutes: $('minutes').value });
}

/* ---------- 業界用語（オフィスデザイン・建築・内装） ---------- */
const DEFAULT_GLOSSARY = [
  '【工事区分・契約】A工事、B工事、C工事、原状回復、スケルトン、居抜き、内装監理、指定業者、工事区分表、オーナー、ビル管理会社、PM会社、デベロッパー、貸方基準',
  '【床】OAフロア、置敷き、タイルカーペット、フロアタイル、長尺シート、塩ビシート、フローリング、巾木、ソフト巾木、セルフレベリング、不陸調整、配線ルート',
  '【壁・天井】LGS、軽量鉄骨下地、PB、石膏ボード、クロス、ダイノックシート、ガラスパーティション、ローパーティション、スチールパーティション、可動間仕切り、造作壁、腰壁、システム天井、在来天井、ジプトーン、岩綿吸音板、天井高、梁、柱、躯体、スラブ、点検口、吸音パネル',
  '【建具・セキュリティ】片開き戸、引戸、ガラス扉、フラッシュ扉、框扉、自動ドア、電気錠、カードリーダー、テンキー、入退室管理、防犯カメラ、セキュリティゲート、セキュリティレベル、ゾーン分け',
  '【設備】空調、パッケージエアコン、天カセ、FCU、ファンコイル、全熱交換器、ロスナイ、換気、スプリンクラー、感知器、煙感知器、熱感知器、誘導灯、非常照明、排煙、防火区画、内装制限、消防法、建築基準法、消防申請、ダウンライト、ライン照明、間接照明、調光、コンセント、OAタップ、分電盤、幹線、弱電、LAN配線、Wi-Fi、アクセスポイント、サーバーラック、UPS、電話工事',
  '【空間】エントランス、受付、待合、応接室、役員室、会議室、ミーティングスペース、Web会議ブース、フォンブース、集中ブース、リフレッシュスペース、カフェスペース、パントリー、執務室、フリーアドレス、固定席、ABW、グループアドレス、ハドルスペース、ファミレス席、ソファ席、ハイカウンター、パーソナルロッカー、書庫、倉庫、サーバー室、更衣室、給湯室、喫煙室、ショールーム',
  '【家具・メーカー】什器、デスク、ワークチェア、上下昇降デスク、キャビネット、ラテラル、ワゴン、ホワイトボード、モニターアーム、サイネージ、ブラインド、ロールスクリーン、オカムラ、コクヨ、イトーキ、内田洋行、プラス、ハーマンミラー、ヴィトラ、スチールケース',
  '【進め方・図面・お金】現調、現地調査、ヒアリング、ワークショップ、基本計画、基本設計、実施設計、レイアウト図、平面図、展開図、天井伏図、パース、仕上表、見積、概算、相見積、VE、減額、坪単価、工程表、着工、竣工、引渡し、施工図、定例、近隣挨拶、搬入、養生、夜間工事、休日工事、竣工検査、是正、手直し、移転、引越し、レイアウト変更、坪、平米、席数、人員計画、ゾーニング、動線、コンセプト',
  '【経営・人事の話題】ブランディング、採用、定着、エンゲージメント、ウェルビーイング、ハイブリッドワーク、出社率、コミュニケーション、ファシリティマネジメント、FM、総務、人事',
  '【社名】ヴィス'
].join('\n');
// 録音中の同時文字起こし（iPhone標準の音声認識）で起きやすい誤変換の置き換え。「誤→正」を1行ずつ。
const DEFAULT_FIXES = [
  'オーエーフロア→OAフロア', 'オーエー→OA', 'エルジーエス→LGS', 'ピービー→PB', 'エービーダブリュー→ABW', 'エフシーユー→FCU', 'ユーピーエス→UPS', 'ブイイー→VE', 'エフエム→FM',
  'エー工事→A工事', 'ビー工事→B工事', 'シー工事→C工事', '現状回復→原状回復', 'げんじょうかいふく→原状回復', 'じゅうき→什器', '汁器→什器', '住器→什器', 'げんちょう→現調', '現長→現調',
  '幅木→巾木', 'くたい→躯体', '区体→躯体', 'しゅんこう→竣工', '春光→竣工', 'そうけんせき→相見積', '相見積もり→相見積', '天かせ→天カセ', 'てんかせ→天カセ',
  'ダイノック→ダイノックシート', 'ダイノックシートシート→ダイノックシート', 'ジプトン→ジプトーン', 'パーテーション→パーティション', '内層→内装', 'ないそう工事→内装工事',
  'ゾーンニング→ゾーニング', 'フリーアドレスせき→フリーアドレス席', '坪たんか→坪単価', 'ウェブ会議→Web会議'
].join('\n');
function parseFixes(text) {
  return (text || '').split('\n').map(l => l.split(/→|->|=>/)).filter(p => p.length === 2 && p[0].trim() && p[0].trim() !== p[1].trim()).map(p => [p[0].trim(), p[1].trim()]);
}
let FIXES = [];
function loadFixes() { FIXES = parseFixes(gmSettings().fixes); }
function applyFixes(text) { let t = text; for (const [a, b] of FIXES) t = t.split(a).join(b); return t; }

/* ---------- Gemini（録音済み音声の文字起こし・議事録） ---------- */
const GM_KEY = 'rec-note-gemini';
const GM_BASE = 'https://generativelanguage.googleapis.com';
const INLINE_MAX = 14 * 1024 * 1024; // これより大きい音声はFiles APIでアップロード
function gmSettings() { let s = {}; try { s = JSON.parse(localStorage.getItem(GM_KEY) || '{}'); } catch (e) {} if (!s.glossary || s.glossary.startsWith('オフィス移転、内装工事、レイアウト')) s.glossary = DEFAULT_GLOSSARY; if (s.fixes == null) s.fixes = DEFAULT_FIXES; return Object.assign({ apiKey: '', model: 'gemini-3.8-flash' }, s); }
function gmSave(s) { try { localStorage.setItem(GM_KEY, JSON.stringify(s)); } catch (e) {} }
function setProgress(msg, mode = 'busy', pct = null) {
  const p = $('aiProgress'); p.textContent = msg; p.className = 'progress' + (msg ? '' : ' hidden') + (mode === 'busy' ? ' busy' : mode === 'err' ? ' err' : '');
  const bar = $('aiBar'), show = msg && mode === 'busy';
  bar.classList.toggle('hidden', !show); bar.classList.toggle('indet', show && pct == null);
  bar.firstElementChild.style.width = (pct == null ? 0 : Math.max(2, Math.min(100, pct))) + '%';
}
// 文字起こしに含まれる最後の時刻 [mm:ss] / [h:mm:ss] から、音声のどこまで進んだかを出す
function lastStamp(t) { let max = 0; for (const m of t.matchAll(/\[(?:(\d+):)?(\d{1,3}):(\d{2})\]/g)) { const sec = (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]); if (sec > max) max = sec; } return max; }
function fmtElapsed(ms) { const sec = Math.floor(ms / 1000); return `${Math.floor(sec / 60)}分${String(sec % 60).padStart(2, '0')}秒`; }
function lockAI(on) { ['gmAll', 'gmTranscribe', 'gmMinutes'].forEach(id => $(id).disabled = on); }
function needKey() { const s = gmSettings(); if (!s.apiKey) { alert('先に「Gemini設定」でAPIキーを登録してください。'); $('settingsBox').open = true; $('settings').scrollIntoView({ behavior: 'smooth' }); return null; } return s; }
function audioMime(blob, name = '') {
  const t = (blob.type || '').toLowerCase(), n = name.toLowerCase();
  if (t.includes('mp4') || t.includes('m4a') || n.endsWith('.m4a')) return 'audio/m4a';
  if (t.includes('mpeg') || t.includes('mp3') || n.endsWith('.mp3')) return 'audio/mp3';
  if (t.includes('wav') || n.endsWith('.wav')) return 'audio/wav';
  if (t.includes('aac') || n.endsWith('.aac')) return 'audio/aac';
  if (t.includes('ogg')) return 'audio/ogg';
  if (t.includes('webm')) return 'audio/webm';
  return 'audio/m4a';
}
function toBase64(blob) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = () => rej(r.error); r.readAsDataURL(blob); }); }
async function gmError(r) {
  let m = `${r.status}`; try { const j = await r.json(); m = (j.error && j.error.message) || m; } catch (e) {}
  const err = msg => Object.assign(new Error(msg), { status: r.status, raw: m });
  if (r.status === 400 && /API key/i.test(m)) return err('APIキーが正しくありません。AI・用語設定を確認してください。');
  if (r.status === 403) return err('APIキーに権限がありません（403）。キーを作り直してください。');
  if (r.status === 404) return err('モデルが見つかりません（404）。');
  if (r.status === 429) return err('無料枠の回数上限に達しました（429）。');
  if (r.status === 503 || r.status === 500 || /high demand|overloaded|unavailable/i.test(m)) return err('Geminiが混雑しています（' + r.status + '）。');
  return err(m);
}
async function uploadFile(s, blob, mime) {
  const start = await fetch(`${GM_BASE}/upload/v1beta/files`, {
    method: 'POST',
    headers: { 'x-goog-api-key': s.apiKey, 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start', 'X-Goog-Upload-Header-Content-Length': String(blob.size), 'X-Goog-Upload-Header-Content-Type': mime, 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: { display_name: 'REC NOTE audio' } })
  });
  if (!start.ok) throw await gmError(start);
  const url = start.headers.get('x-goog-upload-url');
  if (!url) throw new Error('アップロード先を取得できませんでした。音声を短く分けて（14MB以下）試してください。');
  const upText = await new Promise((res, rej) => {
    const x = new XMLHttpRequest(); x.open('POST', url);
    x.setRequestHeader('X-Goog-Upload-Offset', '0'); x.setRequestHeader('X-Goog-Upload-Command', 'upload, finalize');
    x.upload.onprogress = e => { if (e.lengthComputable) { const pc = e.loaded / e.total * 100; setProgress(`音声をアップロード中… ${Math.floor(pc)}%（${(blob.size / 1048576).toFixed(0)}MB）`, 'busy', pc); } };
    x.onload = () => x.status >= 200 && x.status < 300 ? res(x.responseText) : rej(Object.assign(new Error('アップロードに失敗しました（' + x.status + '）。'), { status: x.status }));
    x.onerror = () => rej(Object.assign(new Error('アップロード中に通信が切れました。電波の良い場所でもう一度試してください。'), { status: 0 }));
    x.send(blob);
  });
  let file = JSON.parse(upText).file;
  for (let i = 0; i < 60 && file.state && file.state !== 'ACTIVE'; i++) { // 音声の処理完了を待つ
    if (file.state === 'FAILED') throw new Error('Gemini側で音声の処理に失敗しました。');
    setProgress('Google側で音声を準備しています…', 'busy');
    await new Promise(r => setTimeout(r, 3000));
    const g = await fetch(`${GM_BASE}/v1beta/${file.name}`, { headers: { 'x-goog-api-key': s.apiKey } });
    if (!g.ok) throw await gmError(g);
    file = await g.json();
  }
  return file;
}
const FALLBACK_MODELS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const gmBusy = {}; // 混雑・上限だったモデルは15分間あと回しにする
// 混雑（503/500）は同じモデルで最大3回、間隔を空けて再試行。それでもだめなら、または回数上限（429）・モデルなし（404）なら次のモデルへ。
async function gmGenerateRetry(s, parts, system, label, onText, pctOf) {
  const all = [s.model, ...FALLBACK_MODELS].filter((m, i, a) => m && a.indexOf(m) === i);
  const models = [...all.filter(m => !(gmBusy[m] > Date.now())), ...all.filter(m => gmBusy[m] > Date.now())];
  let last;
  for (let mi = 0; mi < models.length; mi++) {
    const waits = [0, 8000, 20000];
    for (let k = 0; k < waits.length; k++) {
      if (waits[k]) {
        for (let left = waits[k] / 1000; left > 0; left--) { setProgress(`Geminiが混雑中のため、${left}秒後にもう一度試します…（${models[mi]}・${k + 1}/3回目）`); await sleep(1000); }
      }
      try {
        const t0 = Date.now(); let got = '';
        const show = () => {
          const pc = got && pctOf ? pctOf(got) : null;
          const head = got ? (pc != null ? `${label} ${Math.floor(pc)}%` : `${label} ${got.length.toLocaleString()}文字`) : `${label} 音声を解析中…`;
          setProgress(`${head}（経過 ${fmtElapsed(Date.now() - t0)}・${models[mi]}）`, 'busy', pc);
        };
        show(); const tick = setInterval(show, 1000);
        let out;
        try { out = await gmGenerate(Object.assign({}, s, { model: models[mi] }), parts, system, t => { got = t; if (onText) onText(t); show(); }); }
        finally { clearInterval(tick); }
        return Object.assign(out, { model: models[mi] });
      } catch (e) {
        last = e;
        if (e instanceof TypeError || /Load failed|Failed to fetch|NetworkError/i.test(e.message)) { e.status = 0; e.message = '通信が途中で切れました。'; }
        if (!(e.status === 0 || e.status === 503 || e.status === 500 || e.status === 429 || e.status === 404)) throw e; // キー間違いなどは再試行しない
        if (e.status === 429 || e.status === 404) break; // 次のモデルへ
      }
    }
    gmBusy[models[mi]] = Date.now() + 15 * 60e3;
    if (mi + 1 < models.length) { setProgress(`${models[mi]} が使えないため、${models[mi + 1]} に切り替えます…`); await sleep(1500); }
  }
  throw new Error((last ? last.message : '') + ' すべてのモデルで失敗しました。10〜30分ほど時間をおいて、もう一度押してください。');
}
// 返事を少しずつ受け取る（長い音声でも通信が切れにくく、途中経過を画面に出せる）
async function gmGenerate(s, parts, system, onText) {
  const r = await fetch(`${GM_BASE}/v1beta/models/${encodeURIComponent(s.model)}:streamGenerateContent?alt=sse`, {
    method: 'POST', headers: { 'x-goog-api-key': s.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts }], generationConfig: { temperature: 0.2, maxOutputTokens: 65536 } })
  });
  if (!r.ok) throw await gmError(r);
  let text = '', finish = '', buf = '', block = '';
  const take = line => {
    if (!line.startsWith('data:')) return;
    const json = line.slice(5).trim(); if (!json || json === '[DONE]') return;
    let j; try { j = JSON.parse(json); } catch (e) { return; }
    if (j.error) throw Object.assign(new Error(j.error.message || 'Geminiでエラーが起きました。'), { status: j.error.code || 500 });
    const c = (j.candidates || [])[0]; if (!c) { if (j.promptFeedback && j.promptFeedback.blockReason) block = j.promptFeedback.blockReason; return; }
    text += ((c.content && c.content.parts) || []).map(p => p.thought ? '' : (p.text || '')).join('');
    if (c.finishReason) finish = c.finishReason;
    if (onText) onText(text);
  };
  if (r.body && r.body.getReader) {
    const reader = r.body.getReader(), dec = new TextDecoder();
    for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf('\n')) >= 0) { take(buf.slice(0, i).trim()); buf = buf.slice(i + 1); } }
    take(buf.trim());
  } else { (await r.text()).split('\n').forEach(l => take(l.trim())); }
  text = text.trim();
  if (!text) { const e = new Error(block ? 'AIが回答を拒否しました（' + block + '）。' : 'Geminiの回答が空でした。'); e.status = block ? 400 : 503; throw e; }
  return { text, cut: finish === 'MAX_TOKENS' };
}

const TRANSCRIBE_SYSTEM = `あなたは日本語の会議・商談音声の文字起こし担当です。
- 話された内容を、省略や要約をせずに最初から最後まで書き起こす。
- 「えー」「あのー」などのつなぎ言葉と言い直しは取り除き、読みやすい文に整える。意味は変えない。
- 話者が替わるたびに改行し、行頭に [分:秒] と「話者A：」「話者B：」を付ける。名前が会話から分かる場合は名前を使う。
- 遠くの席の声、小さな声、つぶやき、相づち以外の短い発言も省略しない。音量が小さくても、聞き取れる範囲はすべて書き起こす。
- 聞き取れない箇所は「（聞き取れず）」、自信のない語は「（要確認）」を付ける。
- 句読点を付ける。数字・金額・日付は算用数字で書く。
- 文字起こし以外の説明や前置きは書かない。`;
const MINUTES_SYSTEM = `あなたはオフィス内装・移転プロジェクトの議事録作成担当です。会議・商談の文字起こしから、社内共有とお客様への確認にそのまま使える議事録を日本語で作成します。
厳守事項
- 文字起こしにない事実・数字・日付・決定を作らない。推測で補わない。
- 聞き取り誤りと思われる語、意味が曖昧な箇所は「（要確認）」と付ける。
- 金額・数量・寸法・日付・期限・社名・人名は省略せず正確に拾う。
- 文は短く具体的に。抽象的な言い回しや誇張は使わない。
- マークダウン記号（#、**）は使わず、次の書式のプレーンテキストで出力する。
書式
【議事録】
件名：
日時：
参加者：

■ 要旨
（3〜5行）

■ 決定事項
・

■ TODO
・内容／担当／期限（不明なら「未定」）

■ 未決事項・確認事項
・

■ 次回予定
・

■ 数値・条件メモ
・（金額、面積、席数、工期、日程など）`;

/* ---------- 長い音声の切り分け（m4a／mp4のAACを、15分ずつの小さな音声ファイルに分ける） ---------- */
// 音声全体を一度に読み込まずに済むので、1時間を超える録音でも音量補正ができる。
// 対応：ボイスメモ（m4a・AAC）とREC NOTEで録った音声（mp4）。ロスレス（ALAC）などは対象外。
function splitAAC(buf, segSec) {
  const u8 = new Uint8Array(buf), dv = new DataView(buf), N = u8.length;
  if (N > 7 && u8[0] === 0xFF && (u8[1] & 0xF6) === 0xF0) return splitADTS(u8, segSec); // 続き録音でつないだ音声（ADTS）
  const str = o => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  const boxes = (a, b) => { const out = []; let o = a; while (o + 8 <= b) { let size = dv.getUint32(o), hdr = 8; const type = str(o + 4); if (size === 1) { size = Number(dv.getBigUint64(o + 8)); hdr = 16; } else if (size === 0) size = b - o; if (size < hdr || o + size > b) break; out.push({ type, s: o, d: o + hdr, e: o + size }); o += size; } return out; };
  const find = (list, t) => list.find(x => x.type === t);
  const kids = bx => boxes(bx.d, bx.e);
  const top = boxes(0, N), moov = find(top, 'moov'); if (!moov) throw new Error('moovなし');
  let trak = null, ts = 0, asc = null, trackId = 0;
  for (const t of kids(moov).filter(x => x.type === 'trak')) {
    const mdia = find(kids(t), 'mdia'); if (!mdia) continue; const mk = kids(mdia);
    const hdlr = find(mk, 'hdlr'); if (!hdlr || str(hdlr.d + 8) !== 'soun') continue;
    const mdhd = find(mk, 'mdhd'); ts = u8[mdhd.d] === 1 ? dv.getUint32(mdhd.d + 20) : dv.getUint32(mdhd.d + 12);
    const tkhd = find(kids(t), 'tkhd'); trackId = u8[tkhd.d] === 1 ? dv.getUint32(tkhd.d + 20) : dv.getUint32(tkhd.d + 12);
    trak = find(kids(find(mk, 'minf')), 'stbl'); break;
  }
  if (!trak) throw new Error('音声トラックなし');
  const st = kids(trak), stsd = find(st, 'stsd'), entry = boxes(stsd.d + 8, stsd.e)[0];
  if (!entry || entry.type !== 'mp4a') throw new Error('AAC以外の形式（' + (entry && entry.type) + '）');
  const esds = find(boxes(entry.d + 28, entry.e), 'esds'); if (!esds) throw new Error('esdsなし');
  for (let o = esds.d + 4; o < esds.e - 2; o++) { // DecoderSpecificInfo（tag 5）を探す
    if (u8[o] === 0x05) { let p = o + 1, len = 0, k = 0; do { len = (len << 7) | (u8[p] & 0x7f); } while (u8[p++] & 0x80 && ++k < 4); if (len >= 2 && p + 2 <= esds.e) { asc = [u8[p], u8[p + 1]]; break; } }
  }
  if (!asc) throw new Error('AAC設定なし');
  let aot = asc[0] >> 3; const freqIdx = ((asc[0] & 7) << 1) | (asc[1] >> 7), ch = (asc[1] >> 3) & 15;
  if (aot === 5 || aot === 29) aot = 2; // HE-AACはAAC-LCとして扱う
  if (aot < 1 || aot > 4 || freqIdx > 12) throw new Error('未対応のAAC');
  // サンプル（AACフレーム）ごとの位置・長さ・時間を集める
  const off = [], size = [], dur = [];
  const stsz = find(st, 'stsz');
  const count = stsz ? dv.getUint32(stsz.d + 8) : 0;
  if (count > 0) { // 通常のm4a（ボイスメモ）
    const fixed = dv.getUint32(stsz.d + 4);
    for (let i = 0; i < count; i++) size.push(fixed || dv.getUint32(stsz.d + 12 + i * 4));
    const co = find(st, 'stco') || find(st, 'co64'), co64 = co.type === 'co64', nC = dv.getUint32(co.d + 4);
    const chunkOff = i => co64 ? Number(dv.getBigUint64(co.d + 8 + i * 8)) : dv.getUint32(co.d + 8 + i * 4);
    const stsc = find(st, 'stsc'), nE = dv.getUint32(stsc.d + 4);
    let si = 0;
    for (let e = 0; e < nE; e++) {
      const first = dv.getUint32(stsc.d + 8 + e * 12) - 1, per = dv.getUint32(stsc.d + 12 + e * 12);
      const last = e + 1 < nE ? dv.getUint32(stsc.d + 8 + (e + 1) * 12) - 1 : nC;
      for (let c = first; c < last && si < count; c++) { let o = chunkOff(c); for (let k = 0; k < per && si < count; k++) { off.push(o); o += size[si++]; } }
    }
    const stts = find(st, 'stts'), nT = dv.getUint32(stts.d + 4);
    for (let e = 0; e < nT; e++) { const c = dv.getUint32(stts.d + 8 + e * 8), d = dv.getUint32(stts.d + 12 + e * 8); for (let k = 0; k < c; k++) dur.push(d); }
  } else { // 断片化mp4（Safariの録音）
    let defDur = 1024, defSize = 0;
    const mvex = find(kids(moov), 'mvex'); if (mvex) { const trex = find(kids(mvex), 'trex'); if (trex) { defDur = dv.getUint32(trex.d + 12); defSize = dv.getUint32(trex.d + 16); } }
    for (const moof of top.filter(x => x.type === 'moof')) {
      for (const traf of kids(moof).filter(x => x.type === 'traf')) {
        const tk = kids(traf), tfhd = find(tk, 'tfhd'); const fl = dv.getUint32(tfhd.d) & 0xffffff;
        if (dv.getUint32(tfhd.d + 4) !== trackId) continue;
        let p = tfhd.d + 8, base = moof.s, tDur = defDur, tSize = defSize;
        if (fl & 1) { base = Number(dv.getBigUint64(p)); p += 8; } if (fl & 2) p += 4; if (fl & 8) { tDur = dv.getUint32(p); p += 4; } if (fl & 0x10) { tSize = dv.getUint32(p); p += 4; }
        for (const trun of tk.filter(x => x.type === 'trun')) {
          const tf = dv.getUint32(trun.d) & 0xffffff, n = dv.getUint32(trun.d + 4); let q = trun.d + 8, o = base;
          if (tf & 1) { o = base + dv.getInt32(q); q += 4; } if (tf & 4) q += 4;
          for (let i = 0; i < n; i++) { let d = tDur, z = tSize; if (tf & 0x100) { d = dv.getUint32(q); q += 4; } if (tf & 0x200) { z = dv.getUint32(q); q += 4; } if (tf & 0x400) q += 4; if (tf & 0x800) q += 4; off.push(o); size.push(z); dur.push(d); o += z; }
        }
      }
    }
  }
  if (!off.length) throw new Error('音声データなし');
  // 区切りごとにADTS（.aac）にまとめる
  const total = dur.reduce((a, b) => a + b, 0) / ts, segLen = total <= segSec * 1.3 ? total + 1 : segSec;
  const segs = []; let cur = [], curBytes = 0, t = 0, segStart = 0;
  const flush = end => { if (!cur.length) return; const out = new Uint8Array(curBytes); let w = 0; for (const [o, z] of cur) { const L = z + 7; out.set([0xFF, 0xF1, ((aot - 1) << 6) | (freqIdx << 2) | (ch >> 2), ((ch & 3) << 6) | (L >> 11), (L >> 3) & 0xFF, ((L & 7) << 5) | 0x1F, 0xFC], w); out.set(u8.subarray(o, o + z), w + 7); w += L; } segs.push({ st: segStart, en: end, blob: new Blob([out], { type: 'audio/aac' }) }); cur = []; curBytes = 0; segStart = end; };
  for (let i = 0; i < off.length; i++) {
    if (t - segStart >= segLen) flush(t);
    if (off[i] + size[i] <= N && size[i] > 0) { cur.push([off[i], size[i]]); curBytes += size[i] + 7; }
    t += dur[i] / ts;
  }
  flush(t);
  return segs;
}

function splitADTS(u8, segSec) {
  const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  const frames = []; let o = 0, t = 0;
  while (o + 7 <= u8.length && u8[o] === 0xFF && (u8[o + 1] & 0xF6) === 0xF0) {
    const len = ((u8[o + 3] & 3) << 11) | (u8[o + 4] << 3) | (u8[o + 5] >> 5), rate = RATES[(u8[o + 2] >> 2) & 15] || 44100;
    if (len < 7 || o + len > u8.length) break;
    frames.push([o, len, t]); t += 1024 / rate; o += len;
  }
  if (!frames.length) throw new Error('ADTSなし');
  const total = t, segLen = total <= segSec * 1.3 ? total + 1 : segSec, segs = [];
  let a = 0, segStart = 0;
  for (let i = 0; i <= frames.length; i++) {
    const ft = i < frames.length ? frames[i][2] : total;
    if (i === frames.length || ft - segStart >= segLen) {
      const from = frames[a][0], to = i < frames.length ? frames[i][0] : frames[frames.length - 1][0] + frames[frames.length - 1][1];
      segs.push({ st: segStart, en: ft, blob: new Blob([u8.subarray(from, to)], { type: 'audio/aac' }) }); a = i; segStart = ft;
    }
  }
  return segs;
}
// 2つの音声を1本につなぐ（AACの生データ形式に変換して連結）
async function joinAudio(a, b) {
  if (!a) return b; if (!b) return a;
  const toAdts = async x => splitAAC(await x.arrayBuffer(), 1e9)[0].blob;
  return new Blob([await toAdts(a), await toAdts(b)], { type: 'audio/aac' });
}

/* ---------- 音量の自動補正（小さな声を持ち上げる） ---------- */
const BOOST_MAX_SEC = 45 * 60; // 切り分けできない形式の場合、これより長い音声はメモリ不足を避けるため補正しない
async function decodeTo16kMono(blob) {
  const buf = await blob.arrayBuffer();
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new Ctx(1, 16000, 16000);
  const ab = await new Promise((res, rej) => { const p = ctx.decodeAudioData(buf, res, rej); if (p && p.then) p.then(res, rej); });
  if (ab.numberOfChannels === 1) return ab.getChannelData(0);
  const L = ab.getChannelData(0), R = ab.getChannelData(1), m = new Float32Array(L.length);
  for (let i = 0; i < L.length; i++) m[i] = (L[i] + R[i]) / 2;
  return m;
}
// 0.4秒ごとの音量を測り、小さい区間ほど大きく増幅（最大20倍）。無音は増幅しすぎない。最後に音割れ防止。
function boostVoice(x) {
  const W = 6400, n = Math.ceil(x.length / W), g = new Float32Array(n), TARGET = 0.08, FLOOR = 0.0015, MAXG = 20;
  for (let w = 0; w < n; w++) {
    let sum = 0; const a = w * W, b = Math.min(x.length, a + W);
    for (let i = a; i < b; i++) sum += x[i] * x[i];
    const rms = Math.sqrt(sum / Math.max(1, b - a));
    g[w] = rms < FLOOR ? Math.min(4, TARGET / Math.max(rms, 1e-5)) : Math.max(1, Math.min(MAXG, TARGET / rms));
  }
  for (let w = 1; w < n; w++) g[w] = Math.min(g[w], g[w - 1] * 1.6 + 0.2); // 急に大きくならないよう、なめらかに
  for (let w = n - 2; w >= 0; w--) g[w] = Math.min(g[w], g[w + 1] * 1.6 + 0.2);
  const y = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const pos = i / W - 0.5, w0 = Math.max(0, Math.floor(pos)), w1 = Math.min(n - 1, w0 + 1), f = Math.min(1, Math.max(0, pos - w0));
    let v = x[i] * (g[w0] * (1 - f) + g[w1] * f);
    if (v > 0.8 || v < -0.8) v = Math.sign(v) * (0.8 + 0.2 * Math.tanh((Math.abs(v) - 0.8) / 0.2));
    y[i] = v;
  }
  return y;
}
function wav16(samples, rate = 16000) {
  const b = new ArrayBuffer(44 + samples.length * 2), v = new DataView(b);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0, o = 44; i < samples.length; i++, o += 2) { const x = Math.max(-1, Math.min(1, samples[i])); v.setInt16(o, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
  return new Blob([b], { type: 'audio/wav' });
}
// 区間内の相対タイムスタンプ [mm:ss] を、録音全体の時刻にずらす
function shiftStamps(t, off) {
  if (!off) return t;
  return t.replace(/\[(?:(\d+):)?(\d{1,3}):(\d{2})\]/g, (_, h, m, s2) => `[${mmss((+(h || 0)) * 3600 + (+m) * 60 + (+s2) + off)}]`);
}

const SEG_SEC = 15 * 60; // 長い音声は15分ずつ区切って文字起こし（通信切れに強く、区切りごとに保存）
let aiRunning = false;
async function gmTranscribe(opt = {}) {
  const s = needKey(); if (!s) return false;
  let item = await get(selected);
  if (!item.audio) { alert('この記録には音声がありません。'); return false; }
  const dur = item.duration || 0;
  // 前回が途中で止まっていたら、続きから再開できる
  let startSec = 0, acc = '';
  if (opt.auto) { setProgress('録音を保存しました。小さな声も拾えるよう、Geminiで文字起こしし直します…'); }
  else if (item.gmPart && item.gmPart.done > 0 && item.gmPart.done < dur && item.transcript && confirm(`前回は ${mmss(item.gmPart.done)} まで文字起こし済みです。続きから再開しますか？\n（「キャンセル」で最初からやり直します）`)) {
    startSec = item.gmPart.done; acc = item.transcript;
  } else if ($('transcript').value.trim() && !confirm('今の文字起こしを、Geminiの文字起こしで置き換えます。よろしいですか？')) return false;
  lockAI(true); aiRunning = true; lockScreenAwake();
  try {
    const mime = audioMime(item.audio, item.fileName || '');
    const base = `これはオフィスデザイン・内装工事・オフィス移転・建築に関する打合せ（お客様との商談、社内会議、業者との打合せ）です。似た音の一般語より、下の業界用語を優先して聞き取ってください。英字略語（OA、LGS、PB、ABWなど）は英字で書いてください。小さな声や遠くの声も省略せず書き起こしてください。\n用語集（表記の参考）：\n${s.glossary || 'なし'}\n参加者メモ：${$('speakerMap').value.trim() || 'なし'}`;
    let segs = [];
    if (!dur || dur <= SEG_SEC * 1.3) segs.push([0, dur]);
    else for (let st = 0; st < dur; st += SEG_SEC) segs.push([st, Math.min(dur, st + SEG_SEC)]);
    // 音量補正：小さな声を持ち上げてから区間ごとに送る
    //  1) 音声ファイルを15分ずつに切り分け、1区間ずつ補正（長時間でもメモリ不足にならない）
    //  2) 切り分けできない形式で45分以内なら、まるごと読み込んで補正
    let boosted = null, pieces = null;
    if (s.boost !== false && dur > 0) {
      try { setProgress('音声を区間に分けています…'); pieces = splitAAC(await item.audio.arrayBuffer(), SEG_SEC); segs = pieces.map(x => [x.st, Math.min(dur, x.en)]); } catch (e) { pieces = null; }
      if (!pieces && dur <= BOOST_MAX_SEC) {
        try { setProgress('小さな声が聞き取りやすいよう、音量を補正しています…'); boosted = boostVoice(await decodeTo16kMono(item.audio)); } catch (e) { boosted = null; }
      }
    }
    const boostOn = !!(pieces || boosted);
    let wholePart = null;
    const getPart = async (i, st, en) => {
      if (boostOn) {
        const cache = (item.gmSegs || [])[i];
        if (cache && cache.exp > Date.now() && cache.n === segs.length) return { fileData: { mimeType: 'audio/wav', fileUri: cache.uri } };
        setProgress(`小さな声が聞き取りやすいよう、音量を補正しています…（${i + 1}/${segs.length}区間）`);
        const samples = pieces ? boostVoice(await decodeTo16kMono(pieces[i].blob)) : boosted.subarray(Math.floor(st * 16000), Math.floor((en || boosted.length / 16000) * 16000));
        const w = wav16(samples);
        if (w.size <= INLINE_MAX) { setProgress('音声を準備しています…'); return { inlineData: { mimeType: 'audio/wav', data: await toBase64(w) } }; }
        const up = await uploadFile(s, w, 'audio/wav');
        const list = (item.gmSegs || []).slice(); list[i] = { uri: up.uri, exp: Date.now() + 47 * 3600e3, n: segs.length };
        item = await saveCurrent({ gmSegs: list });
        return { fileData: { mimeType: 'audio/wav', fileUri: up.uri } };
      }
      if (wholePart) return wholePart;
      const mime = audioMime(item.audio, item.fileName || '');
      if (item.audio.size <= INLINE_MAX) { setProgress('音声を準備しています…'); return wholePart = { inlineData: { mimeType: mime, data: await toBase64(item.audio) } }; }
      let f = item.gmFile && item.gmFile.exp > Date.now() ? item.gmFile : null; // 再実行時はアップロード済みの音声を使い回す（Google側に48時間保存）
      if (!f) { const up = await uploadFile(s, item.audio, mime); f = { uri: up.uri, mimeType: up.mimeType || mime, exp: Date.now() + 47 * 3600e3 }; item = await saveCurrent({ gmFile: f }); }
      return wholePart = { fileData: { mimeType: f.mimeType, fileUri: f.uri } };
    };
    let cutAny = false;
    for (let i = 0; i < segs.length; i++) {
      const [st, en] = segs[i];
      if (en && en <= startSec) continue;
      const one = segs.length === 1;
      const audioPart = await getPart(i, st, en);
      const prev = acc ? '直前の区間は次の内容で終わっています（重複して書かないでください）：\n' + acc.slice(-200) + '\n' : '';
      const prompt = one ? `この音声を最初から最後まで文字起こししてください。\n${base}`
        : boostOn ? `この音声は、録音全体を区切ったうちの${i + 1}番目の部分です。最初から最後まで文字起こししてください。タイムスタンプはこの音声の先頭を[00:00]として書いてください。\n${prev}${base}`
        : `この音声のうち、${mmss(st)} から ${mmss(en)} までの部分だけを文字起こししてください。それ以外の部分は書かないでください。\nタイムスタンプは音声の先頭からの時刻（例：[${mmss(st)}]）で書いてください。区切りをまたぐ発言は、始まった区間の側に全部書いてください。\n${prev}${base}`;
      const off = boostOn && !one ? st : 0;
      const label = one ? '文字起こし中' : `文字起こし中（${i + 1}/${segs.length}区間）`;
      const prefix = acc ? acc + '\n' : '';
      const { text, cut } = await gmGenerateRetry(s, [audioPart, { text: prompt }], TRANSCRIBE_SYSTEM, label,
        t => { $('transcript').value = prefix + shiftStamps(t, off); $('transcript').scrollTop = $('transcript').scrollHeight; },
        t => dur ? Math.min(99, Math.max(st, Math.min(en, (lastStamp(t) + off) || st)) / dur * 100) : null);
      cutAny = cutAny || cut;
      acc = prefix + applyFixes(shiftStamps(text, off));
      $('transcript').value = acc;
      item = await saveCurrent({ transcript: acc, gmPart: { done: en } }); // 区間ごとに保存（途中で止まっても続きから再開できる）
    }
    boosted = null; pieces = null;
    item = await saveCurrent({ transcript: acc, gmPart: null });
    $('restoreLive').classList.toggle('hidden', !(item.liveTranscript && item.liveTranscript !== acc));
    setProgress(cutAny ? '一部の区間が長すぎて途中で切れた可能性があります。文字起こしを確認してください。' : '文字起こしが完了しました。', cutAny ? 'err' : 'done');
    return true;
  } catch (e) {
    const net = e.status === 0 || /Load failed|Failed to fetch|NetworkError|network/i.test(e.message);
    setProgress(net ? '通信が途中で切れました。画面ロックや電波を確認して、もう一度押してください。続きから再開できます。' : 'エラー：' + e.message, 'err');
    return false;
  } finally { lockAI(false); aiRunning = false; if ($('stopBtn').disabled) releaseWake(); }
}
async function gmMinutes() {
  const s = needKey(); if (!s) return false;
  const text = $('transcript').value.trim();
  if (!text) { alert('先に文字起こしを作成してください。'); return false; }
  if ($('minutes').value.trim() && !confirm('今の議事録を上書きします。よろしいですか？')) return false;
  lockAI(true); aiRunning = true; lockScreenAwake(); setProgress('Geminiが議事録を作成中です…');
  try {
    const item = await get(selected);
    const user = `件名：${item.title}\n日時：${new Date(item.created).toLocaleString('ja-JP')}\n参加者メモ：${$('speakerMap').value.trim() || '未設定'}\n\n文字起こし：\n${text}`;
    const { text: out } = await gmGenerateRetry(s, [{ text: user }], MINUTES_SYSTEM, '議事録を作成中', t => { $('minutes').value = t; });
    $('minutes').value = out;
    await saveCurrent({ transcript: $('transcript').value, speakerMap: $('speakerMap').value, minutes: out, minutesStale: false }); $('minutesStale').classList.add('hidden');
    setProgress('議事録が完成しました。金額・日付・固有名詞を確認してから共有してください。', 'done');
    return true;
  } catch (e) { setProgress('エラー：' + e.message, 'err'); return false; }
  finally { lockAI(false); aiRunning = false; if ($('stopBtn').disabled) releaseWake(); }
}
async function gmAll() { if (await gmTranscribe()) await gmMinutes(); }

/* ---------- 音声ファイルの読み込み（ボイスメモ等） ---------- */
function getDuration(blob) {
  return new Promise(res => { const a = new Audio(), u = URL.createObjectURL(blob); let done = false; const fin = d => { if (done) return; done = true; URL.revokeObjectURL(u); res(d); }; a.preload = 'metadata'; a.onloadedmetadata = () => fin(isFinite(a.duration) ? a.duration : 0); a.onerror = () => fin(0); setTimeout(() => fin(0), 5000); a.src = u; });
}
async function importAudio(file) {
  if (!file) return;
  const duration = await getDuration(file);
  const item = { id: crypto.randomUUID(), title: file.name.replace(/\.[^.]+$/, ''), fileName: file.name, created: file.lastModified || Date.now(), duration: Math.round(duration), audio: new Blob([file], { type: file.type || audioMime(file, file.name) }), transcript: '' };
  await put(item); await render(); await showDetail(item.id);
  setProgress('読み込みました。「Geminiで文字起こし＋議事録を作成」を押してください。', 'done');
}
function fillSettings() { const s = gmSettings(); $('apiKey').value = s.apiKey; $('gmModel').value = s.model; $('glossary').value = s.glossary; $('fixes').value = s.fixes; $('boost').checked = s.boost !== false; loadFixes(); $('keyState').textContent = s.apiKey ? '登録済み' : '未登録'; $('autoGeminiWrap').classList.toggle('hidden', !s.apiKey); }

/* ---------- Claudeアプリで清書する用のコピー ---------- */
async function copyForClaude() {
  const text = $('transcript').value.trim(); if (!text) return alert('文字起こしがありません。');
  const prompt = `以下は打合せの文字起こしです。議事録を作成してください。
条件：文字起こしにない事実・数字は作らない／聞き取り誤りらしい語は「（要確認）」を付ける／金額・日付・期限・社名・人名は正確に拾う／短く具体的な文で書く
構成：件名・日時・参加者／要旨（3〜5行）／決定事項／TODO（内容・担当・期限）／未決事項・確認事項／次回予定／数値・条件メモ

件名：${$('detailTitle').textContent}
参加者：${$('speakerMap').value.trim() || '未設定'}

文字起こし：
${text}`;
  await copyText(prompt, 'コピーしました。Claudeアプリに貼り付けて送信すると、清書された議事録が返ってきます。');
}

/* ---------- 共有・コピー ---------- */
async function shareText(text, title) {
  if (!text.trim()) return alert('共有する内容がありません。');
  if (navigator.share) { try { await navigator.share({ title, text }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  copyText(text);
}
async function copyText(text, msg = 'コピーしました。') { try { await navigator.clipboard.writeText(text); alert(msg); } catch (e) { alert('コピーできませんでした。テキストを長押しして選択してください。'); } }

/* ---------- イベント ---------- */
$('recordBtn').onclick = start; $('pauseBtn').onclick = pause; $('stopBtn').onclick = stop;
$('closeDetail').onclick = () => $('detail').classList.add('hidden');
$('searchRecords').addEventListener('input', render);
$('saveText').onclick = async () => { await saveCurrent({ transcript: $('transcript').value, speakerMap: $('speakerMap').value }); alert('文字起こしと参加者を保存しました。'); };
$('autoMinutes').onclick = autoMinutes;
$('claudeCopy').onclick = copyForClaude;
$('saveMinutes').onclick = async () => { await saveCurrent({ transcript: $('transcript').value, speakerMap: $('speakerMap').value, minutes: $('minutes').value }); alert('議事録を保存しました。'); };
$('copyMinutes').onclick = () => copyText($('minutes').value);
$('shareMinutes').onclick = () => shareText($('minutes').value, $('detailTitle').textContent + ' 議事録');
$('exportMinutes').onclick = () => download(new Blob([$('minutes').value], { type: 'text/plain;charset=utf-8' }), `${safe($('detailTitle').textContent)}_議事録.txt`);
$('exportText').onclick = async () => { const item = await get(selected); download(new Blob([$('transcript').value], { type: 'text/plain;charset=utf-8' }), `${safe(item.title)}_文字起こし.txt`); };
$('exportAudio').onclick = async () => { const item = await get(selected); if (item.audio) download(item.audio, `${safe(item.title)}.${extOf(item.audio.type)}`); };

loadPrefs();
fillSettings();
$('importAudio').onchange = e => { importAudio(e.target.files[0]); e.target.value = ''; };
$('restoreLive').onclick = async () => { const it = await get(selected); if (!confirm('録音中の文字起こし（iPhone標準）に戻しますか？今の文字起こしは消えます。')) return; $('transcript').value = it.liveTranscript; await saveCurrent({ transcript: it.liveTranscript }); $('restoreLive').classList.add('hidden'); };
$('contRec').onclick = () => continueRecording(selected);
$('restoredCont').onclick = () => continueRecording($('restoredCard').dataset.id);
$('restoredOpen').onclick = () => { $('restoredCard').classList.add('hidden'); showDetail($('restoredCard').dataset.id); };
$('restoredClose').onclick = () => $('restoredCard').classList.add('hidden');
$('contCancel').onclick = () => { if ($('stopBtn').disabled) { setContinue(null); setTime(); } };
$('bkMake').onclick = makeBackup; $('bkSave').onclick = saveBackup;
$('bkRestore').onchange = e => { restoreBackup(e.target.files[0]); e.target.value = ''; };
$('gmAll').onclick = gmAll; $('gmTranscribe').onclick = gmTranscribe; $('gmMinutes').onclick = gmMinutes;
$('saveSettings').onclick = () => { gmSave({ apiKey: $('apiKey').value.trim(), model: $('gmModel').value.trim() || 'gemini-3.8-flash', glossary: $('glossary').value.trim(), fixes: $('fixes').value.trim(), boost: $('boost').checked }); fillSettings(); alert('設定を保存しました。'); };
$('clearKey').onclick = () => { if (!confirm('APIキーをこの端末から削除しますか？')) return; const s = gmSettings(); s.apiKey = ''; gmSave(s); fillSettings(); };
$('resetGlossary').onclick = () => { if (confirm('用語集と置き換え辞書を初期値に戻しますか？（追加した語は消えます）')) { $('glossary').value = DEFAULT_GLOSSARY; $('fixes').value = DEFAULT_FIXES; } };
$('fixNow').onclick = async () => { loadFixes(); const before = $('transcript').value, after = applyFixes(before); if (before === after) return alert('置き換える語は見つかりませんでした。'); $('transcript').value = after; await saveCurrent({ transcript: after }); alert('辞書で修正して保存しました。'); };
$('addFix').onclick = async () => {
  const a = $('fixWrong').value.trim(), b = $('fixRight').value.trim();
  if (!a || !b) return alert('「間違って出た言葉」と「正しい言葉」を両方入れてください。');
  const st = gmSettings(); st.fixes = (st.fixes ? st.fixes + '\n' : '') + `${a}→${b}`; gmSave(st); fillSettings();
  const t = applyFixes($('transcript').value); $('transcript').value = t; if (selected) await saveCurrent({ transcript: t });
  $('fixWrong').value = $('fixRight').value = '';
  alert(`「${a}」→「${b}」を辞書に登録し、この文字起こしも修正しました。次回から自動で直ります。`);
};
const isRecording = () => !$('stopBtn').disabled;
const isPaused = () => $('pauseBtn').textContent === '再開';
// 録音の途中で「音声を保存」をオン・オフ
$('saveAudio').onchange = () => {
  savePrefs();
  if (!isRecording()) return;
  if ($('saveAudio').checked) {
    if (!recorder) { audioFrom = nowSec(); startAudio(); }
    else if (recorder.state === 'paused' && !isPaused()) { try { recorder.resume(); } catch (e) {} }
  } else if (recorder && recorder.state === 'recording') { try { recorder.pause(); } catch (e) {} }
};
// 録音の途中で「同時に文字起こし」をオン・オフ
$('autoGemini').onchange = savePrefs;
$('liveText').onchange = () => {
  savePrefs();
  if (!isRecording() || isPaused()) return;
  if ($('liveText').checked) { startRecognition(); $('live').classList.remove('hidden'); liveRender(); }
  else { stopRecognition(); srInfo('文字起こしを停止中'); }
};
if (!SR) {
  $('liveText').disabled = true;
  $('srNote').textContent = 'このブラウザは音声認識に対応していません。iPhoneのSafariで開いてください。';
  $('srNote').classList.add('warn');
} else if (IOS && STANDALONE) {
  $('srNote').textContent = 'ホーム画面から起動したときは、iPhoneの仕様で文字起こしが動かない場合があります。文字が出ないときはSafariで同じURLを開いて使ってください（ホーム画面版とSafari版では保存データが別になります）。';
  $('srNote').classList.add('warn');
}
openDB().then(async () => { await recoverDrafts(); await render(); renderBackupState(); }).catch(e => alert('ローカルデータベースを開けませんでした: ' + e.message));
if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
