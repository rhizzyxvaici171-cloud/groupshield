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
  }

  connected() {
    this.connectedAt = Date.now();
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
      lastClose: this.lastClose
    };
  }
}

/** WhatsApp marks a message it could not decrypt with this stub type */
const CIPHERTEXT = 2;

module.exports = { TtlCache, SentMessages, Health, CIPHERTEXT };
