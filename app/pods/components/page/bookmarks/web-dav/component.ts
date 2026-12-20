/* eslint-disable complexity, no-magic-numbers */

// Vendor
import {action} from '@ember/object';
import {inject as service} from '@ember/service';
import Component from '@glimmer/component';
import {tracked} from '@glimmer/tracking';
import {dropTask} from 'ember-concurrency-decorators';

// Types
import BookmarksWebdav, {
  WebDavConfig,
  WebDavSyncResult,
  WebDavTestResult,
} from 'better-trading/services/bookmarks/webdav';
import FlashMessages from 'ember-cli-flash/services/flash-messages';
import IntlService from 'ember-intl/services/intl';

// Constants
const AUTO_SYNC_OPTIONS = [0, 3, 15, 30, 60];

export default class WebDav extends Component {
  @service('bookmarks/webdav')
  webdav: BookmarksWebdav;

  @service('flash-messages')
  flashMessages: FlashMessages;

  @service('intl')
  intl: IntlService;

  @tracked
  isSettingsOpen = false;

  @tracked
  draft: WebDavConfig = {...this.webdav.config};

  @tracked
  formError: string | null = null;

  @tracked
  testMessage: string | null = null;

  @tracked
  testSucceeded = false;

  @tracked
  enabledTouched = false;

  get autoSyncOptions() {
    return AUTO_SYNC_OPTIONS.map((value) => ({
      value,
      label: this.intl.t(`page.bookmarks.webdav.auto-sync-${value === 0 ? 'off' : value}`),
    }));
  }

  get isSyncDisabled() {
    return !this.webdav.config.enabled || this.webdav.isSyncing;
  }

  get syncButtonLabel() {
    const key = this.webdav.isSyncing ? 'page.bookmarks.webdav.syncing' : 'page.bookmarks.webdav.sync-now';
    return this.intl.t(key);
  }

  get statusText() {
    if (!this.webdav.isConfigured) return this.intl.t('page.bookmarks.webdav.not-configured');
    if (!this.webdav.config.enabled) return this.intl.t('page.bookmarks.webdav.disabled');
    if (this.webdav.isSyncing) return this.intl.t('page.bookmarks.webdav.syncing');
    if (this.webdav.state.lastSyncError) return this.intl.t('page.bookmarks.webdav.status-error');

    if (this.webdav.state.lastSyncedAt) {
      const time = new Date(this.webdav.state.lastSyncedAt).toLocaleString();
      return this.intl.t('page.bookmarks.webdav.status-synced', {time});
    }

    return this.intl.t('page.bookmarks.webdav.status-never');
  }

  get hasLocalBackup() {
    return Boolean(this.webdav.state.lastLocalBackup);
  }

  @dropTask
  *syncTask() {
    const result = (yield this.webdav.syncNow()) as WebDavSyncResult;
    this.showResult(result);
  }

  @dropTask
  *testConnectionTask() {
    this.testMessage = null;

    const validation = this.webdav.validateConfig(this.draft);
    if (validation) {
      this.setTestMessage(this.intl.t(`page.bookmarks.webdav.validation-${validation}`), false);
      return;
    }

    const result = (yield this.webdav.testConnection(this.draft)) as WebDavTestResult;
    if (result.ok) {
      const key = result.exists
        ? 'page.bookmarks.webdav.connection-ok-existing'
        : 'page.bookmarks.webdav.connection-ok';
      this.setTestMessage(this.intl.t(key), true);
    } else {
      this.setTestMessage(this.errorMessageFor(result.errorCode, result.errorStatus), false);
    }
  }

  @dropTask
  *saveSettingsTask() {
    let config = {...this.draft, autoSyncMinutes: Number(this.draft.autoSyncMinutes) || 0};

    if (!this.enabledTouched && !config.enabled && this.webdav.state.lastSyncedAt === null) {
      config = {...config, enabled: true};
    }

    if (config.enabled) {
      const validation = this.webdav.validateConfig(config);
      if (validation) {
        this.formError = this.intl.t(`page.bookmarks.webdav.validation-${validation}`);
        return;
      }
    }

    this.formError = null;
    yield this.webdav.saveConfig(config);
    this.isSettingsOpen = false;
    this.flashMessages.success(this.intl.t('page.bookmarks.webdav.save-success'));
  }

  @action
  openSettings() {
    const draft = {...this.webdav.config};
    if (!draft.enabled && this.webdav.state.lastSyncedAt === null) {
      draft.enabled = true;
    }

    this.draft = draft;
    this.enabledTouched = false;
    this.formError = null;
    this.testMessage = null;
    this.isSettingsOpen = true;
  }

  @action
  closeSettings() {
    this.isSettingsOpen = false;
  }

  @action
  updateField(field: keyof WebDavConfig, value: string | boolean | number) {
    if (field === 'enabled') this.enabledTouched = true;

    this.draft = {...this.draft, [field]: value} as WebDavConfig;
  }

  @action
  changeAutoSync(event: Event) {
    const select = event.target as HTMLSelectElement;
    this.draft = {...this.draft, autoSyncMinutes: Number(select.value) || 0};
  }

  @action
  downloadBackup() {
    const backup = this.webdav.state.lastLocalBackup;
    if (!backup) return;

    const blob = new Blob([backup], {type: 'application/json'});
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'better-trading-bookmarks-local-backup.json';
    link.click();
    window.URL.revokeObjectURL(url);
  }

  private showResult(result: WebDavSyncResult) {
    if (result.ok) {
      const key =
        result.action === 'up-to-date'
          ? 'page.bookmarks.webdav.sync-success-up-to-date'
          : `page.bookmarks.webdav.sync-success-${result.action}`;
      this.flashMessages.success(this.intl.t(key));
      return;
    }

    if (result.action === 'disabled') {
      this.flashMessages.warning(this.intl.t('page.bookmarks.webdav.sync-error-disabled'));
      return;
    }
    if (result.action === 'config') {
      this.flashMessages.warning(this.intl.t('page.bookmarks.webdav.sync-error-config'));
      return;
    }
    if (result.action === 'busy') {
      this.flashMessages.warning(this.intl.t('page.bookmarks.webdav.sync-error-busy'));
      return;
    }

    this.flashMessages.alert(this.errorMessageFor(result.errorCode, result.errorStatus));
  }

  private errorMessageFor(errorCode?: string, errorStatus?: number | null) {
    const code = errorCode || 'unknown';
    return this.intl.t(`page.bookmarks.webdav.sync-error-${code}`, {status: errorStatus ?? ''});
  }

  private setTestMessage(message: string, succeeded: boolean) {
    this.testMessage = message;
    this.testSucceeded = succeeded;
  }
}
