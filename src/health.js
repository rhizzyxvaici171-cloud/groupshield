'use strict';

/**
 * What keeps a long-running WhatsApp bot healthy:
 *
 *  - TtlCache: the retry-counter cache WhatsApp's library asks for, kept
 *    outside the socket so it survives reconnects.
 *  - SentMessages: the bot's recent messages. When a phone cannot decrypt
 *    one, WhatsApp asks the bot to send it again; without this the message
 *    never appears for that student.
 *  - Health: counters for the dashboard and the watchdog.
 */

class TtlCache {
  constructor(ttlMs = 60 * 60000, max = 5000) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.map = new Map();
  }

  get(key) {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.exp < Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key, value) {
    this.map.delete(key);
    this.map.set(key, { value, exp: Date.now() + this.ttlMs });
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    return true;
  }

  del(key) {
    return this.map.delete(key);
  }

  flushAll() {
    this.map.clear();
  }
}

class SentMessages {
  constructor(max = 1000) {
    this.max = max;
    this.map = new Map();
  }

  add(id, message) {
    if (!id || !message) return;
    this.map.set(id, message);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }

  get(id) {
    return this.map.get(id);
  }
}

class Health {
  constructor() {
    this.startedAt = Date.now();
    this.connectedAt = 0;
    this.lastIn = 0;          // last message WhatsApp delivered to the bot
    this.lastOut = 0;         // last message the bot sent successfully
    this.lastProbe = 0;       // last successful check with WhatsApp's servers
    this.probeFailures = 0;
    this.sendFailures = 0;    // in a row
    this.reconnects = 0;
    this.lastReconnect = null; // { at, reason }
    this.decryptFails = [];   // times of messages the bot could not decrypt
    this.aiError = null;      // { at, message }
    this.waVersion = '';      // the WhatsApp Web version presented
    this.lastClose = null;    // { at, code } of the last dropped connection
    this.waitingCount = 0;
    this.waitingSince = 0;    // a message arrived from WhatsApp and has not come out decrypted yet
    this.preKeys = null;      // pre-keys left on WhatsApp's server
    this.preKeysUploadedAt = 0;
    this.activeAt = 0;        // last time WhatsApp accepted 'this device is active'
    this.activeError = '';
    this.receiveCheckAt = 0;
    this.lastFrameAt = 0;     // last message WhatsApp delivered, from any chat, even skipped
    this.unhandledSeen = {};  // stanzas the library does not answer: 'tag/type' -> { n, at }
    this.ignoredCount = 0;    // messages from groups the bot does not look after, dropped unread
  }

  /** WhatsApp delivered a message the bot reads */
  arrived(now = Date.now()) {
    if (!this.waitingSince) {
      this.waitingSince = now;
      this.waitingCount = 0;
    }
    this.waitingCount++;
  }

  /** a message came out the other end; the line is moving */
  processed() {
    this.waitingSince = 0;
    this.waitingCount = 0;
  }

  /**
   * How long messages have been arriving without any coming out. A single
   * message can legitimately produce nothing, so it takes a few.
   */
  stuckMs(now = Date.now()) {
    return this.waitingSince && this.waitingCount >= 3 ? now - this.waitingSince : 0;
  }

  unhandled(tag, type, now = Date.now()) {
    const k = `${tag}${type ? `/${type}` : ''}`;
    const e = (this.unhandledSeen[k] ||= { n: 0, at: 0 });
    e.n++;
    e.at = now;
    const keys = Object.keys(this.unhandledSeen);
    if (keys.length > 20) delete this.unhandledSeen[keys[0]];
  }

  ignored() {
    this.ignoredCount++;
  }

  connected() {
    this.connectedAt = Date.now();
    this.waitingSince = 0;
    this.waitingCount = 0;
    this.probeFailures = 0;
    this.sendFailures = 0;
  }

  reconnecting(reason) {
    this.reconnects++;
    this.lastReconnect = { at: Date.now(), reason };
  }

  sent(ok) {
    if (ok) {
      this.lastOut = Date.now();
      this.sendFailures = 0;
    } else {
      this.sendFailures++;
    }
  }

  decryptFailed(now = Date.now()) {
    this.decryptFails = [...this.decryptFails.filter((t) => now - t < 60 * 60000), now].slice(-200);
  }

  snapshot(now = Date.now()) {
    return {
      startedAt: this.startedAt,
      connectedAt: this.connectedAt,
      lastIn: this.lastIn,
      lastOut: this.lastOut,
      lastProbe: this.lastProbe,
      probeFailures: this.probeFailures,
      sendFailures: this.sendFailures,
      reconnects: this.reconnects,
      lastReconnect: this.lastReconnect,
      decryptFailsHour: this.decryptFails.filter((t) => now - t < 60 * 60000).length,
      aiError: this.aiError,
      waVersion: this.waVersion,
      lastClose: this.lastClose,
      preKeys: this.preKeys,
      preKeysUploadedAt: this.preKeysUploadedAt,
      activeAt: this.activeAt,
      activeError: this.activeError,
      lastFrameAt: this.lastFrameAt,
      unhandled: this.unhandledSeen,
      waitingSince: this.waitingSince,
      waiting: this.waitingCount,
      ignored: this.ignoredCount
    };
  }
}

/** WhatsApp marks a message it could not decrypt with this stub type */
const CIPHERTEXT = 2;

module.exports = { TtlCache, SentMessages, Health, CIPHERTEXT };
