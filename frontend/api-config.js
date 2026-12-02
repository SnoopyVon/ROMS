(function configureRomsApi(root) {
  const isLocalHost = ['localhost', '127.0.0.1'].includes(root.location.hostname);
  const configuredApiUrl = typeof root.ROMS_API_BASE_URL === 'string'
    ? root.ROMS_API_BASE_URL.trim()
    : '';
  const metaApiUrl = root.document
    ?.querySelector('meta[name="roms-api-base-url"]')
    ?.content
    ?.trim();
  const localApiUrl = isLocalHost ? 'http://127.0.0.1:3000' : '';
  root.ROMS_API_BASE_URL = (configuredApiUrl || metaApiUrl || localApiUrl)
    .replace(/\/+$/, '');
})(window);
