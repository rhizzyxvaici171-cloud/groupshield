'use strict';

/** Baileys auth state on top of Storage */
/**
 * isActive: false once this connection has been replaced or logged out. A
 * closing connection can still try to save its (now dead) login a moment
 * later; those writes must not overwrite the fresh login that replaces it.
 */
function createAuthState(storage, baileys, { isActive = () => true } = {}) {
  const { initAuthCreds, BufferJSON, proto } = baileys;
  const read = (key) => {
    const raw = storage.get(key);
    return raw === null ? null : JSON.parse(raw, BufferJSON.reviver);
  };
  const write = (key, value, options) => {
    if (!isActive()) return;
    storage.set(key, value ? JSON.stringify(value, BufferJSON.replacer) : null, options);
  };

  const creds = read('auth:creds') || initAuthCreds();
  /**
   * Another member's group key moves forward with every message they send. An
   * older copy still reads the newer messages, so those updates can wait;
   * saving each one kept the database awake day and night, which uses up a
   * free plan's monthly hours. New keys, and the bot's own, are saved at once.
   */
  const canWait = (type, id, value) => {
    if (type !== 'sender-key' || !value || storage.get(`auth:${type}:${id}`) === null) return false;
    const sender = String(id).split('::')[1] || '';
    const me = [creds.me?.id, creds.me?.lid].filter(Boolean).map((x) => x.split(/[:@]/)[0]);
    return !!sender && me.length > 0 && !me.includes(sender.split('_')[0]);
  };
  return {
    state: {
      creds,
      keys: {
        get: async (type, wanted) => {
          const out = {};
          for (const id of wanted) {
            let v = read(`auth:${type}:${id}`);
            if (type === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v);
            out[id] = v;
          }
          return out;
        },
        set: async (data) => {
          for (const type of Object.keys(data)) {
            for (const [id, v] of Object.entries(data[type])) write(`auth:${type}:${id}`, v, { relaxed: canWait(type, id, v) });
          }
        }
      }
    },
    saveCreds: async () => {
      const linked = (c) => !!(c && c.me && c.account);
      const before = linked(read('auth:creds'));
      write('auth:creds', creds);
      // The moment of linking must survive a crash; later updates are batched.
      if (!before || !linked(creds)) await storage.flush().catch(() => {});
    }
  };
}

async function clearAuth(storage) {
  for (const k of storage.keys('auth:')) storage.set(k, null);
  await storage.flush().catch(() => {});
}

module.exports = { createAuthState, clearAuth };
