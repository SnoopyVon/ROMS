(function configureRomsApi(root) {
  const isLocalHost = ['localhost', '127.0.0.1'].includes(root.location.hostname);
  const defaultApiUrl = isLocalHost
    ? 'http://127.0.0.1:3000'
    : root.location.origin;
  root.ROMS_API_BASE_URL = root.ROMS_API_BASE_URL || defaultApiUrl;
})(window);
