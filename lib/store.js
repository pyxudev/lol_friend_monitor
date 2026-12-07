'use strict';
/**
 * データの保存先（ローカルの JSON ファイル）。
 *
 *   <dataDir>/data.json
 *     { watched, settings, agent, riot, puuids, accessToken }
 *
 * 1 人で使う前提なので DB は使わず、メモリに持った内容をファイルへ書き出す。
 * 書き込みは短い間隔でまとめ、一時ファイルに書いてから rename する（途中で落ちても壊れない）。
 * Discord Webhook・Riot API キー・アクセストークンを含むので、ファイルは本人だけが読める権限で作る。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DEFAULT_SETTINGS } = require('./settings');
const { emptyAgentState } = require('./core');

const FILE_NAME = 'data.json';
const SAVE_DELAY_MS = 500;

function emptyRiotState() {
  return { lastRunAt: 0, lastError: null, players: {}, notified: {}, alerts: [] };
}

function newAccessToken() { return `lfw_${crypto.randomBytes(24).toString('base64url')}`; }

function emptyData() {
  return {
    watched: [],
    settings: { ...DEFAULT_SETTINGS },
    agent: emptyAgentState(),
    riot: emptyRiotState(),
    puuids: { keyId: '', map: {} },
    accessToken: newAccessToken(),
  };
}

/** 読み込んだ内容の欠けている項目を既定値で埋める（古いファイルや手で編集したファイルに備える） */
function normalize(raw) {
  const d = emptyData();
  if (!raw || typeof raw !== 'object') return d;
  return {
    watched: Array.isArray(raw.watched) ? raw.watched : d.watched,
    settings: { ...d.settings, ...(raw.settings || {}) },
    agent: { ...d.agent, ...(raw.agent || {}) },
    riot: { ...d.riot, ...(raw.riot || {}) },
    puuids: raw.puuids && typeof raw.puuids === 'object' ? { keyId: raw.puuids.keyId || '', map: raw.puuids.map || {} } : d.puuids,
    accessToken: typeof raw.accessToken === 'string' && raw.accessToken ? raw.accessToken : d.accessToken,
  };
}

class Store {
  /** @param {string} dir 保存先のディレクトリ */
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, FILE_NAME);
    this.data = null;
    this.timer = null;
  }

  load() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') {
        // 壊れたファイルは上書きせずに退避して、空の状態から始める
        const backup = `${this.file}.broken-${Date.now()}`;
        fs.renameSync(this.file, backup);
        console.warn(`[store] ${this.file} を読めなかったため ${backup} に退避しました: ${e.message}`);
      }
    }
    this.data = normalize(raw);
    if (!raw) this.flush();
    return this.data;
  }

  /** 変更を記録し、少し待ってからまとめて書き出す */
  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, SAVE_DELAY_MS);
  }

  /** すぐに書き出す（終了時など） */
  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error(`[store] ${this.file} への保存に失敗しました（ディスクの空きと権限を確認してください）: ${e.message}`);
    }
  }
}

module.exports = { Store, emptyRiotState, newAccessToken, normalize };
