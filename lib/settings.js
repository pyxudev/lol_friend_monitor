'use strict';
/** 設定・監視リストの既定値と入力検証 */

const { HttpError } = require('./http');

const PLATFORMS = ['jp1', 'kr', 'na1', 'br1', 'la1', 'la2', 'euw1', 'eun1', 'tr1', 'ru', 'me1', 'oc1', 'sg2', 'tw2', 'vn2', 'th2', 'ph2'];

const DEFAULT_SETTINGS = {
  pollIntervalMs: 5000,     // League クライアント（LCU）を確認する間隔
  discordWebhook: '',       // 空なら Discord 通知は無効
  lolOnly: true,            // LoL でオンラインのときだけ通知する
  notifyAwayAsOnline: true, // away / dnd もオンライン扱いにする（false でもゲーム中は常に通知）
  soundEnabled: true,
  quietMinutes: 10,         // 同一プレイヤーへの再通知を抑制する分数
  riotEnabled: true,        // League クライアントが起動していないときは Riot API で試合中を検知する
  riotPlatform: 'jp1',      // Riot API のプラットフォーム（サーバー）
  riotApiKey: '',           // ユーザーが登録した Riot API キー（空なら Riot API は使わない）
};

const MAX_WATCHED = 30;

const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

function applySettingsPatch(s, patch) {
  const num = (v, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : undefined;
  };
  if (patch.pollIntervalMs !== undefined) {
    const v = num(patch.pollIntervalMs, 2000, 60000);
    if (v !== undefined) s.pollIntervalMs = v;
  }
  if (patch.quietMinutes !== undefined) {
    const v = num(patch.quietMinutes, 0, 600);
    if (v !== undefined) s.quietMinutes = v;
  }
  if (patch.discordWebhook !== undefined) {
    const hook = String(patch.discordWebhook || '').trim();
    if (hook && !isDiscordWebhook(hook)) throw new HttpError(400, 'Discord の Webhook URL（https://discord.com/api/webhooks/…）を指定してください');
    s.discordWebhook = hook;
  }
  for (const key of ['lolOnly', 'notifyAwayAsOnline', 'soundEnabled', 'riotEnabled']) {
    if (patch[key] !== undefined) s[key] = !!patch[key];
  }
  if (patch.riotPlatform !== undefined) {
    const p = String(patch.riotPlatform).toLowerCase();
    if (!PLATFORMS.includes(p)) throw new HttpError(400, 'サーバー（プラットフォーム）が不正です');
    s.riotPlatform = p;
  }
  if (patch.riotApiKey !== undefined) {
    const key = String(patch.riotApiKey || '').trim();
    // 有効性は保存時に Riot API に問い合わせて確認する（lib/watcher.js）
    if (key && !/^RGAPI-[0-9a-f-]{36}$/i.test(key)) throw new HttpError(400, 'Riot API キーは RGAPI-… の形式で入力してください');
    s.riotApiKey = key;
  }
  return s;
}

/** 任意の URL へリクエストさせないよう、Discord の Webhook のみ許可する */
function isDiscordWebhook(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:'
      && ['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com'].includes(u.hostname)
      && u.pathname.startsWith('/api/webhooks/');
  } catch (_) { return false; }
}

function publicSettings(s) {
  // 秘密の値はブラウザへ返さない（登録済みかどうかだけ伝える）。LAN 内の他の端末からも開けるため
  return {
    ...s,
    discordWebhook: s.discordWebhook ? '(設定済み)' : '',
    riotApiKey: s.riotApiKey ? `RGAPI-…${s.riotApiKey.slice(-4)}` : '',
  };
}

/** 監視リストへ追加する項目を検証して作る */
function makeWatched(body, friend) {
  const key = str(body.key, 128);
  if (!key) throw new HttpError(400, 'key が必要です');
  return {
    key,
    name: str(body.name || (friend && friend.gameName) || key, 64),
    tag: str(body.tag || (friend && friend.tagLine) || '', 16),
    icon: (friend && friend.icon) || 0,
    note: str(body.note, 100),
    addedAt: new Date().toISOString(),
  };
}

module.exports = {
  PLATFORMS, DEFAULT_SETTINGS, MAX_WATCHED,
  applySettingsPatch, isDiscordWebhook, publicSettings, makeWatched,
};
