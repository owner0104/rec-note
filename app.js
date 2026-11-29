/* REC NOTE v5 — 外部AIなし：iPhone標準の音声認識でリアルタイム文字起こし ＋ 端末内で議事録を自動整理 */
const DB = 'rec-note-db', STORE = 'recordings';
let db, recorder, chunks = [], startedAt = 0, elapsed = 0, tick = null, selected = null, stream = null, wakeLock = null;
let rec = null, recActive = false, lines = [], interim = '';
const $ = id => document.getElementById(id);
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

/* ---------- IndexedDB ---------- */
function openDB() { return new Promise((res, rej) => { const r = indexedDB.open(DB, 1); r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' }); r.onsuccess = () => { db = r.result; res(db); }; r.onerror = () => rej(r.error); }); }
function tx(mode = 'readonly') { return db.transaction(STORE, mode).objectStore(STORE); }
function all() { return new Promise((res, rej) => { const r = tx().getAll(); r.onsuccess = () => res(r.result.sort((a, b) => b.created - a.created)); r.onerror = () => rej(r.error); }); }
function put(item) { return new Promise((res, rej) => { const r = tx('readwrite').put(item); r.onsuccess = res; r.onerror = () => rej(r.error); }); }
function get(id) { return new Promise((res, rej) => { const r = tx().get(id); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
function del(id) { return new Promise((res, rej) => { const r = tx('readwrite').delete(id); r.onsuccess = res; r.onerror = () => rej(r.error); }); }

function nowSec() { return elapsed + (startedAt ? (Date.now() - startedAt) / 1000 : 0); }
function fmt(s) { s = Math.max(0, Math.floor(s || 0)); return [Math.floor(s / 3600), Math.floor(s % 3600 / 60), s % 60].map(n => String(n).padStart(2, '0')).join(':'); }
function mmss(s) { s = Math.floor(s); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; }
function setTime() { $('timer').textContent = fmt(nowSec()); }
function safe(s) { return s.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60); }
function download(blob, name) { const a = document.createElement('a'); const url = URL.createObjectURL(blob); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1500); }
function extOf(type) { return /mp4|m4a|aac/.test(type) ? 'm4a' : 'webm'; }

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
    actions.append(open, remove); div.append(info, actions); root.append(div);
  }
}

/* ---------- リアルタイム文字起こし（iPhone標準の音声認識） ---------- */
function liveRender() {
  const box = $('live');
  const last = lines.slice(-6).map(l => `<p><time>${mmss(l.t)}</time>${esc(l.text)}</p>`).join('');
  box.innerHTML = last + (interim ? `<p class="interim"><time>…</time>${esc(interim)}</p>` : '') || '<p class="ph">話し始めると、ここに文字が出ます。</p>';
  box.scrollTop = box.scrollHeight;
}
function esc(s) { return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function startRecognition() {
  if (!SR) return;
  rec = new SR();
  rec.lang = 'ja-JP'; rec.continuous = true; rec.interimResults = true;
  rec.onresult = e => {
    interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i], text = r[0].transcript.trim();
      if (r.isFinal) { if (text) lines.push({ t: Math.max(0, nowSec() - 3), text }); }
      else interim += text;
    }
    liveRender();
  };
  rec.onerror = e => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { recActive = false; $('liveState').textContent = '音声認識が許可されていません'; } };
  // iPhoneは無音や一定時間で認識が切れるため、録音中は自動で再開する
  rec.onend = () => { if (interim) { lines.push({ t: nowSec(), text: interim }); interim = ''; liveRender(); } if (recActive) setTimeout(() => { try { rec.start(); } catch (e) {} }, 250); };
  recActive = true;
  try { rec.start(); } catch (e) {}
}
function stopRecognition() { recActive = false; try { rec && rec.stop(); } catch (e) {} }

/* ---------- 録音 ---------- */
async function lockScreenAwake() { try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {} }
function releaseWake() { try { wakeLock && wakeLock.release(); } catch (e) {} wakeLock = null; }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (recActive || (recorder && recorder.state === 'recording'))) lockScreenAwake(); });

async function start() {
  lines = []; interim = ''; elapsed = 0;
  const wantAudio = $('saveAudio').checked, wantText = $('liveText').checked && !!SR;
  if (!wantAudio && !wantText) { alert('「音声を保存」か「同時に文字起こし」のどちらかをオンにしてください。'); return; }
  try {
    if (wantAudio) {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      chunks = [];
      const mt = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find(t => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t));
      recorder = mt ? new MediaRecorder(stream, { mimeType: mt }) : new MediaRecorder(stream);
      recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      recorder.start(1000);
    } else recorder = null;
    if (wantText) startRecognition();
    startedAt = Date.now();
    $('live').classList.toggle('hidden', !wantText); liveRender();
    $('liveState').textContent = wantText ? '文字起こし中' : '';
    $('status').textContent = '録音中'; $('status').classList.add('live'); $('meter').classList.add('active');
    $('recordBtn').disabled = true; $('pauseBtn').disabled = false; $('stopBtn').disabled = false; $('saveAudio').disabled = $('liveText').disabled = true;
    tick = setInterval(setTime, 250);
    lockScreenAwake();
  } catch (e) { alert('マイクを利用できません。マイクの許可とHTTPS接続を確認してください。\n' + e.message); }
}
function pause() {
  const paused = $('pauseBtn').textContent === '再開';
  if (!paused) {
    if (recorder && recorder.state === 'recording') recorder.pause();
    stopRecognition(); elapsed = nowSec(); startedAt = 0;
    $('pauseBtn').textContent = '再開'; $('status').textContent = '一時停止'; $('meter').classList.remove('active');
  } else {
    if (recorder && recorder.state === 'paused') recorder.resume();
    if ($('liveText').checked && SR) startRecognition();
    startedAt = Date.now(); $('pauseBtn').textContent = '一時停止'; $('status').textContent = '録音中'; $('meter').classList.add('active');
  }
  setTime();
}
async function stop() {
  elapsed = nowSec(); startedAt = 0;
  stopRecognition(); clearInterval(tick); releaseWake();
  $('recordBtn').disabled = false; $('pauseBtn').disabled = true; $('stopBtn').disabled = true; $('pauseBtn').textContent = '一時停止';
  $('saveAudio').disabled = $('liveText').disabled = false;
  $('status').textContent = '保存中…'; $('status').classList.remove('live'); $('meter').classList.remove('active');
  let audio = null;
  if (recorder && recorder.state !== 'inactive') {
    audio = await new Promise(res => { recorder.onstop = () => res(new Blob(chunks, { type: recorder.mimeType || 'audio/mp4' })); recorder.stop(); });
  }
  if (stream) stream.getTracks().forEach(t => t.stop());
  await new Promise(r => setTimeout(r, 600)); // 認識の最後の結果を待つ
  if (interim) { lines.push({ t: elapsed, text: interim }); interim = ''; }
  const transcript = lines.map(l => `[${mmss(l.t)}] ${l.text}`).join('\n');
  const title = $('recordTitle').value.trim() || `録音 ${new Date().toLocaleString('ja-JP')}`;
  const item = { id: crypto.randomUUID(), title, created: Date.now(), duration: Math.round(elapsed), audio, transcript };
  await put(item);
  elapsed = 0; setTime(); $('live').classList.add('hidden'); $('liveState').textContent = '';
  $('status').textContent = '保存済み'; $('recordTitle').value = '';
  await render(); showDetail(item.id);
}

/* ---------- 詳細 ---------- */
async function showDetail(id) {
  selected = id; const item = await get(id); if (!item) return;
  $('detailTitle').textContent = item.title;
  $('transcript').value = item.transcript || ''; $('speakerMap').value = item.speakerMap || ''; $('minutes').value = item.minutes || '';
  if ($('player').src) URL.revokeObjectURL($('player').src);
  if (item.audio) { $('player').src = URL.createObjectURL(item.audio); $('player').classList.remove('hidden'); $('exportAudio').disabled = false; }
  else { $('player').removeAttribute('src'); $('player').classList.add('hidden'); $('exportAudio').disabled = true; }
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

if (!SR) {
  $('liveText').checked = false; $('liveText').disabled = true;
  $('srNote').textContent = window.navigator.standalone
    ? 'ホーム画面から起動すると、iPhoneでは文字起こしが使えない場合があります。Safariで同じURLを開いて使ってください（ホーム画面版とSafari版では保存データが別になります）。'
    : 'このブラウザは音声認識に対応していません。iPhoneのSafariで開いてください。';
  $('srNote').classList.add('warn');
}
openDB().then(render).catch(e => alert('ローカルデータベースを開けませんでした: ' + e.message));
if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
