function notifyWebsiteCacheInvalidation() {
  const base = String(process.env.WEBSITE_URL || process.env.PORTFOLIO_WEBSITE_URL || '').replace(/\/$/, '');
  const secret = String(process.env.PORTFOLIO_INTEGRATION_SECRET || '');
  if (!base || secret.length < 32) return;
  void fetch(`${base}/api/integration/revalidate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}` },
    signal: AbortSignal.timeout(3000),
  }).catch(() => {});
}

module.exports = { notifyWebsiteCacheInvalidation };
