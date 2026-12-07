'use strict';
/* LoL Friend Watcher — フロントエンド */

const $ = (sel) => document.querySelector(sel);

const el = {
  conn: $('#conn'), connText: $('#conn-text'), banner: $('#banner'),
  friends: $('#friends'), friendsEmpty: $('#friends-empty'), countFriends: $('#count-friends'),
  watched: $('#watched'), watchedEmpty: $('#watched-empty'), countWatched: $('#count-watched'),
  alerts: $('#alerts'), alertsEmpty: $('#alerts-empty'),
  search: $('#search'), filters: $('#filters'),
  btnPerm: $('#btn-perm'), btnRefresh: $('#btn-refresh'), btnSettings: $('#btn-settings'),
  btnTest: $('#btn-test'), btnManualAdd: $('#btn-manual-add'), manualName: $('#manual-name'),
  dlg: $('#dlg-settings'), toasts: $('#toasts'),
  app: $('#app'), onboard: $('#onboard'),
};

// 同じ PC（または LAN）のサーバーから取るだけなので短い間隔でよい。見ていないタブは少し空ける
const POLL_VISIBLE_MS = 3000;
const POLL_HIDDEN_MS = 10000;
/** LAN の端末（スマホなど）で使うアクセストークンの保存先。この PC のブラウザでは使わない */
const TOKEN_KEY = 'lfw.accessToken';

let S = {
  friends: [], watched: [], alerts: [], settings: {}, me: null,
  lcu: { connected: false, mock: false, error: null },
  riot: { available: false, enabled: false, active: false, players: {} },
};
let filter = 'all';
let query = '';

/* ------------------------------------------------------------ helpers */

const AVAIL_LABEL = { chat: 'オンライン', away: '離席中', dnd: '取り込み中', mobile: 'モバイル', offline: 'オフライン' };
const GAME_LABEL = {
  outOfGame: 'ロビー', inQueue: 'キュー中', championSelect: 'チャンピオン選択',
  inGame: 'ゲーム中', hosting_Custom: 'カスタム作成中', hosting_Practicetool: '練習ツール',
  spectating: '観戦中',
};
const PRODUCT_LABEL = {
  league_of_legends: 'League of Legends', valorant: 'VALORANT',
  bacon: 'Legends of Runeterra', wildrift: 'ワイルドリフト',
  riot: 'Riot クライアント', '2xko': '2XKO',
};

/** 一覧で使う状態ラベル */
function statusLabel(f) {
  if (!f.online) return 'オフライン';
  if (f.lolOnline) return GAME_LABEL[f.gameStatus] || AVAIL_LABEL[f.availability] || f.availability;
  // LoL 以外の在席（通知対象外）は、どこに居るのかを出す
  const prod = f.productLabel || PRODUCT_LABEL[f.productId] || '他タイトル';
  return `${prod}（LoL 外）`;
}

/** アラートの見出し */
function alertTitle(a) {
  const where = a.lolOnline === false
    ? (a.productLabel || PRODUCT_LABEL[a.productId] || '他タイトル')
    : 'LoL';
  return a.inGame
    ? `${a.displayName} が ${where} でゲーム中です`
    : `${a.displayName} が ${where} でオンラインになりました`;
}

function iconUrl(id) {
  if (!id) return null;
  return `https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1/profile-icons/${id}.jpg`;
}

function timeAgo(iso) {
  const diff = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (diff < 60) return `${diff}秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)}分前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}時間前`;
  return new Date(iso).toLocaleDateString('ja-JP');
}

function avatarNode(icon, name) {
  if (icon) {
    const img = document.createElement('img');
    img.className = 'avatar';
    img.src = iconUrl(icon);
    img.alt = '';
    img.loading = 'lazy';
    img.onerror = () => img.replaceWith(fallbackNode(name));
    return img;
  }
  return fallbackNode(name);
}

function fallbackNode(name) {
  const d = document.createElement('div');
  d.className = 'avatar-fallback';
  d.textContent = (name || '?').trim().charAt(0).toUpperCase();
  return d;
}

/* ------------------------------------------------------------- 通知系 */

let audioCtx = null;
function beep() {
  if (!S.settings.soundEnabled) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const now = audioCtx.currentTime;
    [880, 1320].forEach((freq, i) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + i * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.25, now + i * 0.14 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.14 + 0.22);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now + i * 0.14);
      osc.stop(now + i * 0.14 + 0.25);
    });
  } catch (_) { /* 音が出せなくても続行 */ }
}

function desktopNotify(alert) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(alertTitle(alert), {
      body: [AVAIL_LABEL[alert.availability] || alert.availability,
             GAME_LABEL[alert.gameStatus] || '',
             alert.statusMessage].filter(Boolean).join(' · '),
      icon: iconUrl(alert.icon) || undefined,
      tag: `lolfw-${alert.key}`,
      renotify: false,
    });
    n.onclick = () => { window.focus(); n.close(); };
  } catch (_) {}
}

function toast(title, sub, kind) {
  const d = document.createElement('div');
  d.className = `toast ${kind || ''}`;
  const icon = document.createElement('div');
  icon.className = 'alert-icon';
  icon.textContent = kind === 'err' ? '!' : (kind === 'info' ? 'i' : '✓');
  const body = document.createElement('div');
  const t = document.createElement('div'); t.className = 'toast-title'; t.textContent = title;
  body.appendChild(t);
  if (sub) { const s = document.createElement('div'); s.className = 'toast-sub'; s.textContent = sub; body.appendChild(s); }
  d.append(icon, body);
  el.toasts.appendChild(d);
  setTimeout(() => { d.classList.add('out'); setTimeout(() => d.remove(), 320); }, 6000);
}

function handleAlert(alert) {
  toast(alertTitle(alert),
        [AVAIL_LABEL[alert.availability], GAME_LABEL[alert.gameStatus]].filter(Boolean).join(' · '),
        alert.inGame ? '' : 'info');
  desktopNotify(alert);
  beep();
}

/* --------------------------------------------------------------- 描画 */

function render() {
  renderConn();
  renderFriends();
  renderWatched();
  renderAlerts();
}

function setBanner(text, kind) {
  el.banner.hidden = !text;
  el.banner.className = 'banner' + (kind ? ` ${kind}` : '');
  el.banner.textContent = text || '';
}

function renderConn() {
  const c = S.lcu;
  const r = S.riot;
  let cls = 'conn-off';
  let text = 'クライアント未起動';
  if (c.connected) {
    cls = c.mock ? 'conn-mock' : 'conn-on';
    text = c.mock ? 'モック（デモデータ）' : 'League クライアントに接続中';
  } else if (r.active) {
    cls = 'conn-riot';
    text = 'Riot API で試合を監視中';
  }
  el.conn.className = `conn ${cls}`;
  el.connText.textContent = text;

  const riotNote = r.active ? ' それまでは Riot API で監視中のプレイヤーの試合開始だけを検知します（約 1 分間隔）。' : '';
  if (c.connected && c.mock) {
    setBanner('モックのデモデータを表示しています。実データを使うには --mock を付けずに起動してください。', 'info');
  } else if (c.connected) {
    setBanner('');
  } else {
    setBanner(`${c.error || 'League クライアントに接続できません'} — League クライアントを起動してログインすると自動で接続します。${riotNote}`
      + (r.active && r.lastError ? ` [Riot API: ${r.lastError}]` : ''), 'info');
  }
}

function matchFilter(f) {
  if (query && !f.displayName.toLowerCase().includes(query)) return false;
  if (filter === 'online') return f.online;
  if (filter === 'lol') return f.lolOnline;
  if (filter === 'ingame') return f.inGame;
  if (filter === 'watched') return isWatched(f.key);
  return true;
}

function isWatched(key) { return S.watched.some((w) => w.key === key); }

/* フォルダー（LCU のフレンドグループ）別の表示 */
const COLLAPSED_KEY = 'lfw.collapsedGroups';
const UNGROUPED = '';
// LCU の既定グループの内部名。表示用の名前に置き換える
const DEFAULT_GROUP_NAMES = new Set(['**Default', '**default']);

function loadCollapsed() {
  try { return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]')); } catch (_) { return new Set(); }
}
function saveCollapsed() {
  try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsedGroups])); } catch (_) { /* 保存できなくても表示は続ける */ }
}
const collapsedGroups = loadCollapsed();

function groupLabel(name) {
  if (name === UNGROUPED) return '未分類';
  if (DEFAULT_GROUP_NAMES.has(name)) return '一般';
  return name;
}

/** 既定グループ → 名前順 → 未分類 の順に並べる */
function compareGroups(a, b) {
  const rank = (n) => (DEFAULT_GROUP_NAMES.has(n) ? 0 : n === UNGROUPED ? 2 : 1);
  return rank(a) - rank(b) || a.localeCompare(b, 'ja');
}

function groupFriends(list) {
  const groups = new Map();
  for (const f of list) {
    const name = f.groupName || UNGROUPED;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(f);   // サーバーで並べ替え済みの順（LoL → 他タイトル → オフライン）を保つ
  }
  return [...groups.entries()].sort(([a], [b]) => compareGroups(a, b));
}

function toggleGroup(name) {
  if (collapsedGroups.has(name)) collapsedGroups.delete(name); else collapsedGroups.add(name);
  saveCollapsed();
  renderFriends();
}

function groupHeader(name, members, open) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'group-head';
  btn.setAttribute('aria-expanded', String(open));
  const caret = document.createElement('span'); caret.className = 'group-caret'; caret.textContent = '▸';
  const label = document.createElement('span'); label.className = 'group-name'; label.textContent = groupLabel(name);
  const count = document.createElement('span');
  count.className = 'group-count';
  const online = members.filter((f) => f.online).length;
  count.textContent = `${online} / ${members.length}`;
  count.title = 'オンライン / 人数';
  btn.append(caret, label, count);
  btn.onclick = () => toggleGroup(name);
  return btn;
}

function renderFriends() {
  const list = S.friends.filter(matchFilter);
  el.countFriends.textContent = `LoL ${S.friends.filter((f) => f.lolOnline).length} / 全${S.friends.length}`;
  el.friends.textContent = '';

  if (!list.length) {
    el.friendsEmpty.hidden = false;
    el.friendsEmpty.textContent = S.friends.length
      ? '条件に合うフレンドがいません。'
      : (S.lcu.connected ? 'フレンドが見つかりませんでした。' : 'League クライアントを起動するとフレンドが表示されます。');
    return;
  }
  el.friendsEmpty.hidden = true;

  const frag = document.createDocumentFragment();
  for (const [name, members] of groupFriends(list)) {
    // 検索中は見つかった人が隠れないよう、たたんだフォルダーも開いて見せる
    const open = !!query || !collapsedGroups.has(name);
    const section = document.createElement('div');
    section.className = 'group';
    section.appendChild(groupHeader(name, members, open));
    if (open) for (const f of members) section.appendChild(friendRow(f));
    frag.appendChild(section);
  }
  el.friends.appendChild(frag);
}

function friendRow(f) {
  const row = document.createElement('div');
  row.className = 'row' + (f.online ? '' : ' is-offline');

  const wrap = document.createElement('div');
  wrap.className = 'avatar-wrap';
  wrap.appendChild(avatarNode(f.icon, f.gameName));
  const pres = document.createElement('span');
  pres.className = `pres pres-${f.availability}`;
  pres.title = AVAIL_LABEL[f.availability] || f.availability;
  wrap.appendChild(pres);

  const main = document.createElement('div');
  main.className = 'row-main';
  const nameLine = document.createElement('div');
  nameLine.className = 'row-name';
  const nm = document.createElement('span'); nm.textContent = f.gameName;
  nameLine.appendChild(nm);
  if (f.tagLine) { const tg = document.createElement('span'); tg.className = 'row-tag'; tg.textContent = `#${f.tagLine}`; nameLine.appendChild(tg); }

  const sub = document.createElement('div');
  sub.className = 'row-sub';
  const st = document.createElement('span');
  st.className = 'st' + (!f.online || !f.lolOnline ? ' st-other'
    : (f.gameStatus === 'inGame' || f.gameStatus === 'spectating' ? ' st-ingame'
      : (f.inGame ? ' st-queue' : '')));
  st.textContent = statusLabel(f);
  sub.appendChild(st);
  // フォルダー名は見出しに出すので、行には出さない
  const extra = [f.level ? `Lv.${f.level}` : '', f.statusMessage].filter(Boolean).join(' · ');
  if (extra) { const e = document.createElement('span'); e.textContent = ' · ' + extra; sub.appendChild(e); }

  main.append(nameLine, sub);

  const star = document.createElement('button');
  star.className = 'star' + (isWatched(f.key) ? ' on' : '');
  star.textContent = isWatched(f.key) ? '★' : '☆';
  star.title = isWatched(f.key) ? '監視を解除' : 'LoL でオンラインになったら通知する';
  star.onclick = () => toggleWatch(f);

  row.append(wrap, main, star);
  return row;
}

function renderWatched() {
  el.countWatched.textContent = String(S.watched.length);
  el.watched.textContent = '';
  el.watchedEmpty.hidden = S.watched.length > 0;

  const frag = document.createDocumentFragment();
  for (const w of S.watched) {
    const live = S.friends.find((f) => f.key === w.key);
    const row = document.createElement('div');
    row.className = 'row' + (live && live.online ? '' : ' is-offline');

    const wrap = document.createElement('div');
    wrap.className = 'avatar-wrap';
    wrap.appendChild(avatarNode((live && live.icon) || w.icon, w.name));
    const pres = document.createElement('span');
    pres.className = `pres pres-${live ? live.availability : 'offline'}`;
    wrap.appendChild(pres);

    const main = document.createElement('div');
    main.className = 'row-main';
    const nameLine = document.createElement('div');
    nameLine.className = 'row-name';
    const nm = document.createElement('span'); nm.textContent = w.name;
    nameLine.appendChild(nm);
    if (w.tag) { const tg = document.createElement('span'); tg.className = 'row-tag'; tg.textContent = `#${w.tag}`; nameLine.appendChild(tg); }
    const sub = document.createElement('div');
    sub.className = 'row-sub';
    const rp = S.riot.players && S.riot.players[w.key];
    if (live) {
      sub.textContent = statusLabel(live);
    } else if (S.riot.active && rp) {
      const st = document.createElement('span');
      st.className = 'st' + (rp.inGame ? ' st-ingame' : ' st-other');
      st.textContent = rp.error ? rp.error
        : (rp.inGame ? `試合中${rp.queue ? `（${rp.queue}）` : ''}${rp.startedAt ? ` · ${timeAgo(new Date(rp.startedAt).toISOString()).replace('前', '')}経過` : ''}` : '試合していない');
      const src = document.createElement('span'); src.className = 'src-badge'; src.textContent = 'Riot API';
      sub.append(st, src);
    } else if (S.riot.active && !w.tag) {
      sub.textContent = 'タグが無いため Riot API で確認できません';
    } else {
      sub.textContent = S.lcu.connected ? 'フレンドリストに未確認' : '状態不明（League クライアント未起動）';
    }
    main.append(nameLine, sub);

    const del = document.createElement('button');
    del.className = 'row-remove';
    del.textContent = '✕';
    del.title = '監視を解除';
    del.onclick = () => removeWatch(w.key);

    row.append(wrap, main, del);
    frag.appendChild(row);
  }
  el.watched.appendChild(frag);
}

function renderAlerts() {
  el.alerts.textContent = '';
  el.alertsEmpty.hidden = S.alerts.length > 0;
  const frag = document.createDocumentFragment();
  for (const a of S.alerts.slice(0, 30)) {
    const row = document.createElement('div');
    row.className = 'alert-row';
    const ic = document.createElement('div'); ic.className = 'alert-icon'; ic.textContent = '✓';
    const tx = document.createElement('div'); tx.className = 'alert-text';
    tx.textContent = a.source === 'riot'
      ? `${a.displayName} が試合開始${a.statusMessage ? `（${a.statusMessage}）` : ''}`
      : (a.inGame
        ? `${a.displayName} がゲーム中（${GAME_LABEL[a.gameStatus] || a.gameStatus}）`
        : `${a.displayName} が ${a.lolOnline === false ? (a.productLabel || '他タイトル') : 'LoL'} でオンライン`);
    if (a.source === 'riot') { const b = document.createElement('span'); b.className = 'src-badge'; b.textContent = 'Riot API'; tx.appendChild(b); }
    const tm = document.createElement('div'); tm.className = 'alert-time'; tm.textContent = timeAgo(a.at);
    row.append(ic, tx, tm);
    frag.appendChild(row);
  }
  el.alerts.appendChild(frag);
}

/* ---------------------------------------------------------- API 呼び出し */

function getToken() { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (_) { return ''; } }
function setToken(t) { try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch (_) {} }

async function api(path, opts = {}) {
  const token = opts.token !== undefined ? opts.token : getToken();
  const res = await fetch(path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      'X-LFW': '1',   // サーバーはこのヘッダーの無い API 呼び出しを拒否する（別サイトからの送信対策）
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (res.status === 401 && running && opts.token === undefined) {
    logout('アクセストークンが無効です。PC の画面の「設定」→「スマホから開く」で最新のトークンを確認してください');
    throw new Error('ログインが必要です');
  }
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).error || msg; } catch (_) {}
    throw new Error(msg);
  }
  return res.json();
}

async function toggleWatch(f) {
  try {
    if (isWatched(f.key)) {
      await api(`/api/watch?key=${encodeURIComponent(f.key)}`, { method: 'DELETE' });
      S.watched = S.watched.filter((w) => w.key !== f.key);
    } else {
      const r = await api('/api/watch', {
        method: 'POST',
        body: JSON.stringify({ key: f.key, name: f.gameName, tag: f.tagLine }),
      });
      S.watched = r.watched;
      toast(`${f.displayName} を監視リストに追加しました`, 'LoL でオンラインになると通知します', 'info');
    }
    renderFriends(); renderWatched();
  } catch (e) { toast('操作に失敗しました', e.message, 'err'); }
}

async function removeWatch(key) {
  try {
    await api(`/api/watch?key=${encodeURIComponent(key)}`, { method: 'DELETE' });
    S.watched = S.watched.filter((w) => w.key !== key);
    renderFriends(); renderWatched();
  } catch (e) { toast('削除に失敗しました', e.message, 'err'); }
}

async function manualAdd() {
  const raw = el.manualName.value.trim();
  if (!raw) return;
  const [name, tag = ''] = raw.split('#');
  const key = `${name.trim()}#${tag.trim()}`.toLowerCase();
  try {
    const r = await api('/api/watch', { method: 'POST', body: JSON.stringify({ key, name: name.trim(), tag: tag.trim() }) });
    S.watched = r.watched;
    el.manualName.value = '';
    renderWatched(); renderFriends();
    toast(`${raw} を追加しました`, tag.trim()
      ? 'フレンドリスト上の名前と一致したとき、または League クライアント未起動中は Riot API で試合開始を検知したときに通知します'
      : 'タグ（#以降）が無いと Riot API での検知はできません', 'info');
  } catch (e) { toast('追加に失敗しました', e.message, 'err'); }
}

/* ------------------------------------------------------------- 設定 UI */

let session = { local: false };   // この PC のブラウザか（/api/session）
let access = null;                 // スマホから開くための URL とトークン（この PC でだけ取れる）

/** 「スマホから開く」欄。この PC のブラウザでだけ表示する */
async function renderAccess() {
  $('#sec-access').hidden = !session.local;
  $('#sec-device').hidden = session.local;
  if (!session.local) return;
  try {
    access = await api('/api/access');
  } catch (e) {
    $('#access-urls').textContent = `確認できませんでした: ${e.message}`;
    return;
  }
  $('#access-urls').textContent = access.lan
    ? (access.urls.length ? access.urls.join('\n') : 'LAN のアドレスが見つかりません（ネットワークに接続しているか確認してください）')
    : '--host 127.0.0.1 で起動しているため、この PC 以外からは開けません';
  $('#access-token').value = access.token;
}

async function copyText(text, label) {
  try { await navigator.clipboard.writeText(text); toast(`${label}をコピーしました`, null, 'info'); }
  catch (_) { toast('コピーできませんでした', '手動で選択してコピーしてください', 'err'); }
}

async function openSettings() {
  $('#set-interval').value = Math.round((S.settings.pollIntervalMs || 5000) / 1000);
  $('#set-quiet').value = S.settings.quietMinutes ?? 10;
  $('#set-lolonly').checked = S.settings.lolOnly !== false;
  $('#set-away').checked = !!S.settings.notifyAwayAsOnline;
  $('#set-sound').checked = !!S.settings.soundEnabled;
  $('#set-webhook').value = '';
  $('#set-webhook').placeholder = S.settings.discordWebhook ? '(設定済み — 変更する場合のみ入力)' : 'https://discord.com/api/webhooks/…';
  $('#set-riot').checked = S.settings.riotEnabled !== false;
  $('#set-platform').value = S.settings.riotPlatform || 'jp1';
  $('#set-riotkey').value = '';
  $('#set-riotkey').placeholder = S.settings.riotApiKey
    ? `${S.settings.riotApiKey}（登録済み — 変更する場合のみ入力）`
    : 'RGAPI-…';
  $('#btn-clear-riotkey').hidden = !S.settings.riotApiKey;
  $('#riot-note').textContent = '監視リストの Riot ID が試合を開始したら通知します（約 1 分間隔。ロビー・キュー中は検知できません）。'
    + (S.settings.riotApiKey ? '' : '下の欄に Riot API キーを登録すると使えます。');
  el.dlg.showModal();
  await renderAccess();
}

$('#btn-copy-token').onclick = () => access && copyText(access.token, 'アクセストークン');
$('#btn-rotate-token').onclick = async () => {
  if (!confirm('アクセストークンを再発行しますか？\nスマホなど、ほかの端末は新しいトークンで入り直す必要があります。')) return;
  try {
    await api('/api/access/rotate', { method: 'POST' });
    await renderAccess();
    toast('アクセストークンを再発行しました', null, 'info');
  } catch (e) { toast('再発行に失敗しました', e.message, 'err'); }
};
$('#btn-clear-riotkey').onclick = async () => {
  if (!confirm('登録した Riot API キーを削除しますか？\nLeague クライアントを起動していないときの試合検知が止まります。')) return;
  try {
    const r = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ riotApiKey: '' }) });
    S.settings = r.settings;
    $('#set-riotkey').placeholder = 'RGAPI-…';
    $('#btn-clear-riotkey').hidden = true;
    toast('Riot API キーを削除しました', null, 'info');
    pollState();
  } catch (e) { toast('削除に失敗しました', e.message, 'err'); }
};
$('#btn-logout').onclick = () => {
  if (!confirm('この端末からログアウトしますか？\nもう一度開くには、PC の画面に表示されるアクセストークンが必要です。')) return;
  el.dlg.close();
  logout();
};

el.dlg.addEventListener('close', async () => {
  if (el.dlg.returnValue !== 'save') return;
  const patch = {
    pollIntervalMs: Number($('#set-interval').value) * 1000,
    quietMinutes: Number($('#set-quiet').value),
    lolOnly: $('#set-lolonly').checked,
    notifyAwayAsOnline: $('#set-away').checked,
    soundEnabled: $('#set-sound').checked,
    riotPlatform: $('#set-platform').value,
    riotEnabled: $('#set-riot').checked,
  };
  const hook = $('#set-webhook').value.trim();
  if (hook) patch.discordWebhook = hook;
  const riotKey = $('#set-riotkey').value.trim();
  if (riotKey) patch.riotApiKey = riotKey;
  try {
    const r = await api('/api/settings', { method: 'PUT', body: JSON.stringify(patch) });
    S.settings = r.settings;
    toast('設定を保存しました', riotKey ? 'Riot API キーを確認して登録しました' : null, 'info');
    pollState();   // Riot API の利用可否などをすぐ反映する
  } catch (e) { toast('保存に失敗しました', e.message, 'err'); }
});

/* ------------------------------------------------------------ イベント */

el.search.addEventListener('input', () => { query = el.search.value.trim().toLowerCase(); renderFriends(); });

el.filters.addEventListener('click', (ev) => {
  const btn = ev.target.closest('.chip');
  if (!btn) return;
  filter = btn.dataset.filter;
  el.filters.querySelectorAll('.chip').forEach((c) => c.classList.toggle('chip-on', c === btn));
  renderFriends();
});

el.btnSettings.onclick = openSettings;
el.btnRefresh.onclick = async () => {
  try { applyState(await api('/api/refresh', { method: 'POST' })); } catch (e) { toast('更新に失敗しました', e.message, 'err'); }
};
el.btnTest.onclick = async () => {
  try {
    const r = await api('/api/test-notify', { method: 'POST' });
    handleAlert(r.alert);
    if (r.discord && !r.discord.ok) toast('Discord への送信に失敗しました', r.discord.error || `HTTP ${r.discord.status}`, 'err');
  } catch (e) { toast('テストに失敗', e.message, 'err'); }
};
el.btnManualAdd.onclick = manualAdd;
el.manualName.addEventListener('keydown', (e) => { if (e.key === 'Enter') manualAdd(); });

el.btnPerm.onclick = async () => {
  const p = await Notification.requestPermission();
  syncNotifyButton();
  if (p === 'granted') toast('デスクトップ通知を有効にしました', null, 'info');
};

function syncNotifyButton() {
  if (!('Notification' in window)) return;
  if (Notification.permission === 'default') {
    el.btnPerm.hidden = false;
    el.btnPerm.textContent = '通知を許可';
    el.btnPerm.disabled = false;
  } else if (Notification.permission === 'denied') {
    el.btnPerm.hidden = false;
    el.btnPerm.textContent = '通知がブロック中';
    el.btnPerm.title = 'ブラウザのアドレスバーのサイト設定からこのページの通知を許可してください。画面内のトーストと通知音は引き続き動作します。';
    el.btnPerm.disabled = true;
  } else {
    el.btnPerm.hidden = true;
  }
}
syncNotifyButton();

/* ------------------------------------------------- 状態の取得（ポーリング） */

const seenAlerts = new Set();
let firstState = true;

function applyState(data) {
  // 新しいアラートだけ通知する（初回取得分は既読扱い）
  for (const a of [...(data.alerts || [])].reverse()) {
    if (seenAlerts.has(a.id)) continue;
    seenAlerts.add(a.id);
    if (!firstState) handleAlert(a);
  }
  firstState = false;
  S = { ...S, ...data };
  render();
}

let pollTimer = null;
let running = false;
async function pollState() {
  clearTimeout(pollTimer);
  try {
    applyState(await api('/api/state'));
  } catch (e) {
    if (!running) return;
    el.conn.className = 'conn conn-off';
    el.connText.textContent = 'LoL Friend Watcher に再接続中…';
    setBanner('LoL Friend Watcher に接続できません。PC で起動しているか（npm start）を確認してください。');
  }
  if (running) pollTimer = setTimeout(pollState, pollInterval());
}

function pollInterval() {
  return document.visibilityState === 'hidden' ? POLL_HIDDEN_MS : POLL_VISIBLE_MS;
}

// タブに戻ってきたら、次の定期取得を待たずにすぐ最新にする
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && running) pollState();
});

/* ---------------------------------------------------------- ログイン */

function showApp(loggedIn) {
  el.app.hidden = !loggedIn;
  el.onboard.hidden = loggedIn;
  el.btnSettings.hidden = !loggedIn;
  el.btnRefresh.hidden = !loggedIn;
  if (!loggedIn) {
    el.banner.hidden = true;
    el.conn.className = 'conn conn-off';
    el.connText.textContent = '未ログイン';
  }
}

function start() {
  showApp(true);
  running = true;
  firstState = true;
  seenAlerts.clear();
  pollState();
}

/** アクセストークンが無効になった（再発行された）ときや、ログアウトしたとき */
function logout(message) {
  setToken('');
  running = false;
  clearTimeout(pollTimer);
  S = { ...S, friends: [], watched: [], alerts: [] };
  showApp(false);
  if (message) toast(message, null, 'info');
}

async function login() {
  const t = $('#login-token').value.trim();
  if (!t) return;
  try {
    await api('/api/session', { token: t });
    setToken(t);
    $('#login-token').value = '';
    session = { local: false };
    start();
  } catch (e) { toast('ログインに失敗しました', e.message, 'err'); }
}
$('#btn-login').onclick = login;
$('#login-token').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });

/** 起動時: この PC ならそのまま、LAN の端末なら保存済みのトークンで入る */
async function boot() {
  try {
    session = await api('/api/session');
    start();
  } catch (_) {
    showApp(false);
  }
}

setInterval(renderAlerts, 30000); // 「〜分前」表示を更新
boot();
