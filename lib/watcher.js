'use strict';
/**
 * 監視の本体。同じプロセスの中で
 *   League クライアント（LCU）の確認 → 通知判定 → Discord 通知 → 保存
 * を行い、画面（server.js）には現在の状態を渡す。
 *
 * 以前の Web 版（Vercel + エージェント）では、エージェントから Vercel へ送っていた処理をここで直接行う。
 */

const { applyPush, agentLive, toAgentCore, resyncPresence, emptyFriendsDoc, MAX_ALERTS } = require('./core');
const { runRiotCheck, riotActive, validateApiKey } = require('./riot');
const { notifyAll, postDiscord } = require('./notify');
const { applySettingsPatch, publicSettings, makeWatched, MAX_WATCHED } = require('./settings');
const { newAccessToken } = require('./store');
const { HttpError } = require('./http');

const RIOT_TICK_MS = 15000;     // Riot API のチェックが必要かを見る間隔（実際の確認は riot.js が約 1 分に 1 回に制限）
const SAVE_EVERY_MS = 60000;    // 通知判定に関わる変化が無くても、この間隔で保存する（再起動後に基準を使えるように）

/** LCU のフレンドオブジェクトから必要な項目だけを取り出す */
function pick(f) {
  if (!f) return null;
  const lol = f.lol || {};
  const o = {
    gameName: f.gameName, tagLine: f.tagLine, gameTag: f.gameTag, name: f.name,
    icon: f.icon, availability: f.availability,
    productId: f.productId, product: f.product,
    statusMessage: f.statusMessage,
    groupName: f.groupName, displayGroupName: f.displayGroupName,
    summonerLevel: f.summonerLevel,
    lol: { gameStatus: lol.gameStatus, gameQueueType: lol.gameQueueType, level: lol.level },
  };
  if (f.puuid) o.puuid = f.puuid; else if (f.pid) o.pid = f.pid;
  return o;
}

class Watcher {
  /**
   * @param {{ store: import('./store').Store, source: { getFriends(): Promise<object[]>, getCurrentSummoner(): Promise<object|null> }, mock?: boolean }} opts
   */
  constructor({ store, source, mock = false }) {
    this.store = store;
    this.source = source;
    this.mock = mock;
    this.friendsDoc = emptyFriendsDoc();   // フレンド一覧はメモリだけに持つ（毎回 LCU から取り直せる）
    this.me = null;
    this.lastConnected = null;
    this.lastSavedSig = '';
    this.lastSavedAt = 0;
    this.riotRunning = false;
    this.timers = [];
    this.stopped = false;
  }

  get data() { return this.store.data; }

  /* ---------------------------------------------------------- LCU */

  async collect() {
    try {
      const friends = (await this.source.getFriends()).map(pick);
      if (!this.me) this.me = pick(await this.source.getCurrentSummoner());
      return { connected: true, mock: this.mock, me: this.me, friends };
    } catch (err) {
      this.me = null;
      const error = err && err.code === 'NO_CREDENTIALS'
        ? 'League クライアントが起動していません（lockfile を検出できませんでした）'
        : (err && err.message) || String(err);
      return { connected: false, mock: this.mock, error };
    }
  }

  /** LCU を 1 回確認して、通知判定・通知・保存まで行う */
  async tick(now = Date.now()) {
    const payload = await this.collect();
    if (payload.connected !== this.lastConnected) {
      console.log(payload.connected
        ? `[watcher] League クライアントに接続しました（フレンド ${payload.friends.length} 人）`
        : `[watcher] ${payload.error}`);
      this.lastConnected = payload.connected;
    }

    const d = this.data;
    const { agent, friendsDoc, alerts } = applyPush({ watched: d.watched, settings: d.settings }, d.agent, d.riot, payload, now);
    d.agent = agent;
    this.friendsDoc = friendsDoc;
    this.saveIfChanged(now, alerts.length > 0);
    await this.notify(alerts);
    return alerts;
  }

  /** 通知判定に関わる状態が変わったとき（と一定間隔）だけファイルに書く */
  saveIfChanged(now, force) {
    const a = this.data.agent;
    const sig = JSON.stringify([a.prev, a.notified, a.alerts.length, a.connected, a.resetBaseline]);
    if (force || sig !== this.lastSavedSig || now - this.lastSavedAt >= SAVE_EVERY_MS) {
      this.lastSavedSig = sig;
      this.lastSavedAt = now;
      this.store.save();
    }
  }

  async notify(alerts) {
    if (!alerts.length) return;
    for (const a of alerts) console.log(`[watcher] 通知: ${a.displayName}${a.inGame ? '（ゲーム中）' : ''}`);
    await notifyAll(this.data.settings, alerts);
  }

  lcuLive(now = Date.now()) { return agentLive(this.data.agent, now); }

  /* ---------------------------------------------------------- Riot API */

  async riotTick({ force = false, now = Date.now() } = {}) {
    if (this.riotRunning) return null;
    this.riotRunning = true;
    try {
      const d = this.data;
      const r = await runRiotCheck(
        { settings: d.settings, watched: d.watched, agent: d.agent, riot: d.riot, puuids: d.puuids },
        { now, force, lcuLive: this.lcuLive(now) },
      );
      if (!r) return null;
      d.riot = r.riot;
      d.puuids = r.puuids;
      this.store.save();
      await this.notify(r.alerts);
      return r;
    } finally {
      this.riotRunning = false;
    }
  }

  /* ---------------------------------------------------------- ループ */

  start() {
    const loop = async () => {
      if (this.stopped) return;
      try { await this.tick(); } catch (e) { console.error('[watcher] 確認中にエラー:', e.message); }
      this.timers[0] = setTimeout(loop, this.data.settings.pollIntervalMs);
    };
    const riotLoop = async () => {
      if (this.stopped) return;
      try { await this.riotTick(); } catch (e) { console.error('[riot]', e.message); }
      this.timers[1] = setTimeout(riotLoop, RIOT_TICK_MS);
    };
    loop();
    riotLoop();
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.store.flush();
  }

  /* ---------------------------------------------------------- 画面向け */

  publicState(now = Date.now()) {
    const d = this.data;
    const live = this.lcuLive(now);
    const hasKey = !!d.settings.riotApiKey;
    const alerts = [...(d.agent.alerts || []), ...(d.riot.alerts || [])]
      .sort((a, b) => (a.at < b.at ? 1 : -1))
      .slice(0, MAX_ALERTS);
    return {
      now: new Date(now).toISOString(),
      lcu: {
        connected: live,
        mock: this.mock,
        error: live ? null : d.agent.error,
      },
      riot: {
        available: hasKey,           // API キーが登録されている
        enabled: !!d.settings.riotEnabled,
        active: riotActive(d.settings, live),
        lastRunAt: d.riot.lastRunAt ? new Date(d.riot.lastRunAt).toISOString() : null,
        lastError: d.riot.lastError,
        players: d.riot.players,
      },
      me: live ? this.friendsDoc.me : null,
      friends: live ? this.friendsDoc.friends : [],
      watched: d.watched,
      settings: publicSettings(d.settings),
      alerts,
    };
  }

  addWatch(body) {
    const d = this.data;
    const key = String((body && body.key) || '').trim();
    if (!d.watched.some((w) => w.key === key)) {
      if (d.watched.length >= MAX_WATCHED) throw new HttpError(400, `監視できるのは ${MAX_WATCHED} 人までです`);
      // フレンド一覧から追加した場合はアイコンなどを引き継ぐ
      const f = this.friendsDoc.friends.find((x) => x.key === key);
      d.watched = [...d.watched, makeWatched(body || {}, f)];
      this.store.save();
    }
    return d.watched;
  }

  removeWatch(key) {
    const d = this.data;
    const next = d.watched.filter((w) => w.key !== key);
    if (next.length !== d.watched.length) {
      d.watched = next;
      this.store.save();
    }
    return d.watched;
  }

  async updateSettings(patch) {
    const d = this.data;
    const next = applySettingsPatch({ ...d.settings }, patch || {});

    // 新しい Riot API キーは、保存する前に Riot に問い合わせて使えるか確かめる
    const keyChanged = next.riotApiKey !== d.settings.riotApiKey;
    if (keyChanged && next.riotApiKey) {
      const r = await validateApiKey(next.riotApiKey, next.riotPlatform);
      if (!r.ok) throw new HttpError(400, `Riot API キーを確認できませんでした: ${r.error}`);
    }
    const lolOnlyChanged = next.lolOnly !== d.settings.lolOnly;
    d.settings = next;

    // キーが変わったら前回の確認結果とエラーを捨て、すぐ確認し直す（通知ログは残す）
    if (keyChanged) d.riot = { ...d.riot, players: {}, lastRunAt: 0, lastError: null };
    // 「在席」の定義が変わると全員が新規オンライン扱いになりかねないので基準を取り直す
    if (lolOnlyChanged) d.agent = resyncPresence(toAgentCore(d.agent), this.friendsDoc.friends, next);
    this.store.save();
    return publicSettings(next);
  }

  async testNotify() {
    const alert = {
      id: `test-${Date.now()}`,
      key: 'test',
      displayName: 'テスト通知',
      icon: 0,
      availability: 'chat',
      gameStatus: 'outOfGame',
      inGame: false,
      lolOnline: true,
      productId: 'league_of_legends',
      productLabel: 'League of Legends',
      reason: 'online',
      source: 'test',
      statusMessage: '通知の動作確認です',
      at: new Date().toISOString(),
    };
    const hook = this.data.settings.discordWebhook;
    const discord = hook ? await postDiscord(hook, alert) : null;
    return { alert, discord };
  }

  /** スマホなどからのアクセス用トークンを作り直す（今ログインしている他の端末はログアウトされる） */
  rotateAccessToken() {
    this.data.accessToken = newAccessToken();
    this.store.flush();
    return this.data.accessToken;
  }
}

module.exports = { Watcher, pick };
