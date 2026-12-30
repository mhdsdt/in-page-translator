const SHARED_ENTRIES = {
  page: 'src/page/index.ts',
  popup: 'src/popup/index.ts',
  download: 'src/offline/download-worker.ts',
  packs: 'src/packs/index.ts',
  'bergamot/translator-worker': 'src/offline/bergamot-worker.ts',
};

const SHARED_BUDGETS = {
  'page.js': 42 * 1024,
  'popup.js': 110 * 1024,
  'packs.js': 110 * 1024,
  'download.js': 5 * 1024,
  'bergamot/translator-worker.js': 5 * 1024,
  'theme.css': 10 * 1024,
  'popup.css': 10 * 1024,
  'packs.css': 12 * 1024,
};

export const HOSTS = {
  offscreen: {
    engineSenderPath: 'offline.html',
    entryPoints: {
      ...SHARED_ENTRIES,
      background: 'src/offline/host-offscreen-sw.ts',
      offline: 'src/offline/host-offscreen-doc.ts',
    },
    excludeStatic: new Set(['manifest.json']),
    requiredAssets: ['background.js', 'offline.html', 'offline.js'],
    forbiddenAssets: new Set(),
    budgets: {
      ...SHARED_BUDGETS,
      'offline.js': 110 * 1024,
      'background.js': 5 * 1024,
    },
  },
  'event-page': {
    engineSenderPath: '_generated_background_page.html',
    entryPoints: {
      ...SHARED_ENTRIES,
      background: 'src/offline/host-event-page.ts',
    },
    excludeStatic: new Set(['manifest.json', 'offline.html']),
    requiredAssets: ['background.js'],
    forbiddenAssets: new Set(['offline.html', 'offline.js']),
    budgets: {
      ...SHARED_BUDGETS,
      'background.js': 115 * 1024,
    },
  },
};

export const TARGETS = {
  chrome: {
    host: HOSTS.offscreen,
    esbuildTarget: 'chrome138',
    manifest(base, version) {
      return {
        manifest_version: base.manifest_version,
        name: base.name,
        version,
        description: base.description,
        minimum_chrome_version: '138',
        permissions: [...base.permissions, 'offscreen'],
        host_permissions: base.host_permissions,
        options_ui: base.options_ui,
        background: { service_worker: 'background.js' },
        content_security_policy: base.content_security_policy,
        action: base.action,
        icons: base.icons,
        commands: base.commands,
      };
    },
    verifyManifest(manifest, label, errors) {
      if (manifest.background?.service_worker !== 'background.js' || manifest.background?.scripts) {
        errors.push(`${label}/manifest.json must declare background.service_worker = "background.js" without background.scripts`);
      }
      if (!manifest.minimum_chrome_version) {
        errors.push(`${label}/manifest.json must declare minimum_chrome_version`);
      }
      if (!(manifest.permissions ?? []).includes('offscreen')) {
        errors.push(`${label}/manifest.json must include "offscreen" permission`);
      }
      if (manifest.browser_specific_settings) {
        errors.push(`${label}/manifest.json must not declare browser_specific_settings`);
      }
    },
  },
  firefox: {
    host: HOSTS['event-page'],
    esbuildTarget: 'firefox140',
    manifest(base, version) {
      return {
        manifest_version: base.manifest_version,
        name: base.name,
        version,
        description: base.description,
        browser_specific_settings: {
          gecko: {
            id: 'in-page-translator@mhdsdt.github.io',
            strict_min_version: '140.0',
            data_collection_permissions: {
              required: ['none'],
            },
          },
          gecko_android: {
            strict_min_version: '142.0',
          },
        },
        permissions: [...base.permissions],
        host_permissions: base.host_permissions,
        options_ui: base.options_ui,
        background: { scripts: ['background.js'] },
        content_security_policy: base.content_security_policy,
        action: base.action,
        icons: base.icons,
        commands: base.commands,
      };
    },
    verifyManifest(manifest, label, errors) {
      if (JSON.stringify(manifest.background?.scripts) !== JSON.stringify(['background.js']) || manifest.background?.service_worker) {
        errors.push(`${label}/manifest.json must declare background.scripts = ["background.js"] without background.service_worker`);
      }
      if (manifest.minimum_chrome_version) {
        errors.push(`${label}/manifest.json must not declare minimum_chrome_version`);
      }
      if ((manifest.permissions ?? []).includes('offscreen')) {
        errors.push(`${label}/manifest.json must not include "offscreen" permission`);
      }
      const gecko = manifest.browser_specific_settings?.gecko;
      if (!gecko?.id || !/^[\w.-]+@[\w.-]+$/u.test(gecko.id)) {
        errors.push(`${label}/manifest.json must declare a valid browser_specific_settings.gecko.id`);
      }
      if (!gecko?.strict_min_version || !/^\d+\.\d+$/u.test(gecko.strict_min_version)) {
        errors.push(`${label}/manifest.json must declare browser_specific_settings.gecko.strict_min_version`);
      }
      if (JSON.stringify(gecko?.data_collection_permissions?.required) !== JSON.stringify(['none'])) {
        errors.push(`${label}/manifest.json must declare data_collection_permissions.required = ["none"]`);
      }
      if (!manifest.browser_specific_settings?.gecko_android?.strict_min_version) {
        errors.push(`${label}/manifest.json must declare browser_specific_settings.gecko_android.strict_min_version`);
      }
    },
  },
};
