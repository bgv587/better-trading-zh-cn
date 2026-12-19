/* eslint-env node */

'use strict';

const npmPackage = require('../package.json');
const fs = require('fs');

function buildChangelog(slug) {
  const localizedMarkdown = {};
  const localizedPath = `./changelogs/${slug}.zh-cn.md`;

  if (fs.existsSync(localizedPath)) {
    localizedMarkdown['zh-cn'] = fs.readFileSync(localizedPath, 'utf-8');
  }

  return {
    markdown: fs.readFileSync(`./changelogs/${slug}.md`, 'utf-8'),
    localizedMarkdown,
    slug,
  };
}

// eslint-disable-next-line complexity
module.exports = function (environment) {
  const ENV = {
    modulePrefix: 'better-trading',
    podModulePrefix: 'better-trading/pods',
    environment,
    locationType: 'hash',
    rootURL: '/',
  };

  ENV.EmberENV = {
    LOG_VERSION: false,
    EXTEND_PROTOTYPES: false,
    FEATURES: {
      EMBER_METAL_TRACKED_PROPERTIES: true,
    },
  };

  ENV.APP = {
    version: npmPackage.version,
    changelog: npmPackage.changelog ? buildChangelog(npmPackage.changelog) : null,
    imageResourcePrefix: environment === 'development' ? 'ember-build/assets/images' : 'assets/images',
    discordUrl: 'http://discord.exile.center',
    tftDiscordUrl: 'https://discord.gg/tftrove',
    githubUrl: 'https://github.com/Pacoaldev/better-trading',
    chaosRecipeOverlayUrl: 'https://github.com/exile-center/chaos-recipe-overlay',
    browser: process.env.TARGET_BROWSER || 'chrome',
    locationPollingIntervalInMilliseconds: 500,
    maximumHistoryLength: 50,
  };

  ENV.flashMessageDefaults = {
    extendedTimeout: 200,
    timeout: 4500,
    types: ['alert', 'success', 'warning'],
  };

  ENV.fontawesome = {
    icons: {
      'free-solid-svg-icons': [
        'chevron-down',
        'folder-plus',
        'plus-square',
        'save',
        'trash-alt',
        'check',
        'times',
        'info-circle',
        'ellipsis-h',
        'sort',
        'compress-alt',
        'angle-right',
        'angle-left',
        'link',
        'clipboard',
        'file-import',
        'file-export',
        'exclamation-circle',
        'history',
        'folder-open',
        'circle-notch',
        'check-circle',
        'thumbtack',
        'archive',
        'undo',
        'sync-alt',
        'cog',
      ],
      'free-brands-svg-icons': ['github', 'discord'],
    },
  };

  if (environment === 'test') {
    ENV.locationType = 'none';

    ENV.APP.rootElement = '#ember-testing';
    ENV.APP.autoboot = false;

    ENV.APP.locationPollingIntervalInMilliseconds = 50;
    ENV.APP.maximumHistoryLength = 5;
  }

  return ENV;
};
