const { webFrame } = require('electron');

const CHROME_VERSION = process.versions.chrome || '134.0.6998.205';
const CHROME_MAJOR = CHROME_VERSION.split('.')[0] || '134';

const injectScript = `
(() => {
  try {
    // Only patch navigator.webdriver if Blink did not already clear it (avoid non-native getter fingerprint)
    if (navigator.webdriver === true) {
      Object.defineProperty(Navigator.prototype, 'webdriver', {
        get: () => false,
        configurable: true,
      });
    }

    // Keep Page Visibility always 'visible' so background AI tabs (Gemini, AI Studio, Qwen, Z.ai)
    // never pause rendering, timers, or streaming while another tab is active on top.
    Object.defineProperty(Document.prototype, 'hidden', {
      get: () => false,
      configurable: true,
    });
    Object.defineProperty(Document.prototype, 'visibilityState', {
      get: () => 'visible',
      configurable: true,
    });

    // Align navigator.userAgentData with Google Chrome (prevents Electron/Chromium brand mismatch)
    if (navigator.userAgentData) {
      const brands = [
        { brand: 'Chromium', version: ${JSON.stringify(CHROME_MAJOR)} },
        { brand: 'Not:A-Brand', version: '24' },
        { brand: 'Google Chrome', version: ${JSON.stringify(CHROME_MAJOR)} },
      ];
      const fullVersionList = [
        { brand: 'Chromium', version: ${JSON.stringify(CHROME_VERSION)} },
        { brand: 'Not:A-Brand', version: '24.0.0.0' },
        { brand: 'Google Chrome', version: ${JSON.stringify(CHROME_VERSION)} },
      ];
      const fakeUAData = {
        brands,
        mobile: false,
        platform: 'Windows',
        toJSON() {
          return { brands, mobile: false, platform: 'Windows' };
        },
        getHighEntropyValues(hints) {
          const res = {
            brands,
            mobile: false,
            platform: 'Windows',
          };
          if (Array.isArray(hints)) {
            if (hints.includes('architecture')) res.architecture = 'x86';
            if (hints.includes('bitness')) res.bitness = '64';
            if (hints.includes('model')) res.model = '';
            if (hints.includes('platformVersion')) res.platformVersion = '15.0.0';
            if (hints.includes('uaFullVersion')) res.uaFullVersion = ${JSON.stringify(CHROME_VERSION)};
            if (hints.includes('fullVersionList')) res.fullVersionList = fullVersionList;
            if (hints.includes('wow64')) res.wow64 = false;
          }
          return Promise.resolve(res);
        },
      };
      Object.defineProperty(Navigator.prototype, 'userAgentData', {
        get: () => fakeUAData,
        configurable: true,
      });
    }

    // Ensure window.chrome has standard Chrome properties (Electron leaves window.chrome as {})
    const chromeObj = window.chrome || {};
    if (!chromeObj.runtime) {
      chromeObj.runtime = {
        PlatformOs: { MAC: 'mac', WIN: 'win', ANDROID: 'android', CROS: 'cros', LINUX: 'linux', OPENBSD: 'openbsd' },
        PlatformArch: { ARM: 'arm', ARM64: 'arm64', X86_32: 'x86-32', X86_64: 'x86-64', MIPS: 'mips', MIPS64: 'mips64' },
        RequestUpdateCheckStatus: { THROTTLED: 'throttled', NO_UPDATE: 'no_update', UPDATE_AVAILABLE: 'update_available' },
        OnInstalledReason: { INSTALL: 'install', UPDATE: 'update', CHROME_UPDATE: 'chrome_update', SHARED_MODULE_UPDATE: 'shared_module_update' },
        OnRestartRequiredReason: { APP_UPDATE: 'app_update', OS_UPDATE: 'os_update', PERIODIC: 'periodic' },
      };
    }
    if (!chromeObj.app) {
      chromeObj.app = {
        isInstalled: false,
        InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
        getDetails: () => null,
        getIsInstalled: () => false,
      };
    }
    if (!chromeObj.csi) {
      chromeObj.csi = () => ({ startE: Date.now(), onloadT: Date.now(), pageT: performance.now(), tran: 15 });
    }
    if (!chromeObj.loadTimes) {
      chromeObj.loadTimes = () => ({
        requestTime: Date.now() / 1000,
        startLoadTime: Date.now() / 1000,
        commitLoadTime: Date.now() / 1000,
        finishDocumentLoadTime: Date.now() / 1000,
        finishLoadTime: Date.now() / 1000,
        firstPaintTime: Date.now() / 1000,
        firstPaintAfterLoadTime: 0,
        navigationType: 'Other',
        wasFetchedViaSpdy: true,
        wasNpnNegotiated: true,
        npnNegotiatedProtocol: 'h2',
        wasAlternateProtocolAvailable: false,
        connectionInfo: 'h2',
      });
    }
    // Align navigator.languages & permissions if missing or mismatched
    if (!Array.isArray(navigator.languages) || navigator.languages.length === 0) {
      Object.defineProperty(Navigator.prototype, 'languages', {
        get: () => ['en-US', 'en'],
        configurable: true,
      });
    }
    if (window.outerWidth === 0 && window.innerWidth > 0) {
      Object.defineProperty(window, 'outerWidth', { get: () => window.innerWidth, configurable: true });
      Object.defineProperty(window, 'outerHeight', { get: () => window.innerHeight + 80, configurable: true });
    }
    if (navigator.permissions && typeof navigator.permissions.query === 'function') {
      const origQuery = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (params) => {
        if (params && params.name === 'notifications' && typeof Notification !== 'undefined') {
          return Promise.resolve({ state: Notification.permission === 'default' ? 'prompt' : Notification.permission, onchange: null });
        }
        return origQuery(params);
      };
    }
    Object.defineProperty(window, 'chrome', {
      value: chromeObj,
      writable: true,
      configurable: true,
    });
  } catch {
    // ignore
  }
})();
`;

function runPreloadInjection() {
  try {
    if (!webFrame || typeof webFrame.executeJavaScript !== 'function') return;
    webFrame.executeJavaScript(injectScript);
  } catch {
    // ignore widget/frame teardown during navigation or preload
  }
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', runPreloadInjection, { once: true });
} else {
  runPreloadInjection();
}
