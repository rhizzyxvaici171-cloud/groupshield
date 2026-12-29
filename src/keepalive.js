'use strict';

/**
 * Free hosts (Render's free plan) put a web service to sleep after about
 * 15 minutes without visitors, which drops the WhatsApp connection and
 * misses scheduled classes. Visiting our own public address every 5 minutes
 * counts as a visitor, so the service stays awake. It cannot wake a service
 * that is already asleep; an outside monitor (UptimeRobot) covers that.
 */
function startKeepAwake({ url, logger, intervalMs = 5 * 60000, retryMs = 30000, fetchImpl = fetch }) {
  if (!url) return { stop() {}, enabled: false };
  const target = `${String(url).replace(/\/+$/, '')}/healthz`;
  let failures = 0;
  let retry = null;
  const ping = async () => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 30000);
    try {
      const res = await fetchImpl(target, { signal: ctl.signal, headers: { 'User-Agent': 'groupshield-keepawake' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (failures) logger.info('keep-awake ping working again');
      failures = 0;
    } catch (e) {
      failures++;
      // Two missed visits in a row are enough to fall asleep: try again soon.
      if (failures < 6) {
        clearTimeout(retry);
        retry = setTimeout(ping, retryMs);
        if (retry.unref) retry.unref();
      }
      if (failures === 1 || failures % 6 === 0) logger.warn({ error: e.message, target }, 'keep-awake ping failed');
    } finally {
      clearTimeout(t);
    }
  };
  const timer = setInterval(ping, intervalMs);
  if (timer.unref) timer.unref();
  logger.info({ target, minutes: intervalMs / 60000 }, 'keep-awake on');
  return { stop: () => { clearInterval(timer); clearTimeout(retry); }, ping, enabled: true, target };
}

module.exports = { startKeepAwake };
