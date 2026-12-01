const path = require('node:path');
const { fork } = require('node:child_process');
const { attachChildProcess } = require('./bandwidthTracker');

// Opt-in process supervisor for hosts that run the existing Node web service.
// The worker keeps its own Mongo connection and durable lease/outbox.
function startPortfolioWorkerService() {
  if (process.env.ENABLE_PORTFOLIO_WORKER !== 'true') return { stop: async () => {} };
  if (!process.env.PORTFOLIO_WEBSITE_URL || (process.env.PORTFOLIO_INTEGRATION_SECRET || '').length < 32) {
    console.error('[portfolio] Worker disabled: configure website URL and integration secret.');
    return { stop: async () => {} };
  }
  let worker, restart, stopping = false;
  function launch() {
    if (stopping) return;
    worker = fork(path.join(__dirname, '../scripts/portfolioWorker.js'), [], { cwd: path.join(__dirname, '..'), stdio: 'inherit', windowsHide: true });
    attachChildProcess(worker);
    worker.once('error', error => console.error('[portfolio] Worker process error:', error.code || 'unknown'));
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
      if (!child.killed) child.kill('SIGTERM');
    });
  }
  process.once('exit', stopSync);
  launch();
  console.log('[portfolio] Worker supervisor started.');
  return { stop };
}
module.exports = { startPortfolioWorkerService };
