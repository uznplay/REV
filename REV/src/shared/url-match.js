/**
 * Match a URL against Chrome/Tampermonkey-style match patterns or RegExp strings.
 * Supported:
 *   - "<all_urls>" or "*"
 *   - Glob patterns like "*://*.github.com/*", "https://example.com/app/*"
 *   - Regex strings wrapped in slashes: "/^https:\\/\\/api\\./"
 */
function matchUrlPattern(url, pattern) {
  if (!url || !pattern) return false;
  const p = String(pattern).trim();
  if (p === '<all_urls>' || p === '*') return true;

  if (p.startsWith('/') && p.endsWith('/') && p.length > 2) {
    try {
      const re = new RegExp(p.slice(1, -1));
      return re.test(url);
    } catch {
      return false;
    }
  }

  // Convert wildcard pattern to regex
  const escaped = p
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  try {
    return new RegExp(`^${escaped}$`, 'i').test(url);
  } catch {
    return false;
  }
}

function matchesAny(url, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return patterns.some((pat) => matchUrlPattern(url, pat));
}

module.exports = {
  matchUrlPattern,
  matchesAny,
};
