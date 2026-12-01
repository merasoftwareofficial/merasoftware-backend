const path = require('node:path');
const { fork } = require('node:child_process');
const { attachChildProcess } = require('./bandwidthTracker');

// Opt-in supervisor for the WhatsApp sender (whatsapp/, ESM). It runs as its own process so a
// WhatsApp crash restarts only the sender, never the API. Same pattern as portfolioWorkerService.
// Default OFF: a missing or unset ENABLE_WHATSAPP never connects a number or sends a message.
function startWhatsappWorkerService() {
  if (process.env.ENABLE_WHATSAPP !== 'true') return { stop: async () => {} };
  let worker, restart, stopping = false;
  function launch() {
    if (stopping) return;
    worker = fork(path.join(__dirname, '../whatsapp/src/index.js'), [], {
      cwd: path.join(__dirname, '..'), stdio: 'inherit', windowsHide: true,
      env: { ...process.env, ENABLE_SENDER: 'true', WHATSAPP_EMBEDDED: 'true' },
    });
    attachChildProcess(worker);
    worker.once('error', error => console.error('[whatsapp] Worker process error:', error.code || 'unknown'));
    worker.once('exit', () => {
      if (!stopping) restart = setTimeout(launch, 15_000);
    });
  }
  function stopSync() {
    stopping = true; clearTimeout(restart);
    if (worker && worker.exitCode === null && worker.signalCode === null && !worker.killed) worker.kill('SIGTERM');
  }
  function stop(timeoutMs = 8_000) {
    stopping = true; clearTimeout(restart);
    const child = worker;
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        done();
      }, timeoutMs);
      timer.unref();
      child.once('exit', done);
      if (child.connected) {
        try { child.send('shutdown'); } catch {}
      }
      if (process.platform !== 'win32' && !child.killed) child.kill('SIGTERM');
    });
  }
  process.once('exit', stopSync);
  // Render's free plan shows no memory graph; the worker logs its own memory, this logs the API's.
  setInterval(() => console.log(`[whatsapp] backend memory rss=${Math.round(process.memoryUsage().rss / 1048576)}MB`), 10 * 60_000).unref();
  launch();
  console.log('[whatsapp] Worker supervisor started.');
  return { stop };
}
module.exports = { startWhatsappWorkerService };
