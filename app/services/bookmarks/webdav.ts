/* eslint-disable complexity, no-magic-numbers, no-throw-literal */

// Vendor
import Service, {inject as service} from '@ember/service';
import {tracked} from '@glimmer/tracking';

// Types
import Bookmarks from 'better-trading/services/bookmarks';
import Storage from 'better-trading/services/storage';
import {BookmarksFolderWithTrades, BookmarksSyncSnapshot} from 'better-trading/types/bookmarks';
import {TradeSiteVersion} from 'better-trading/types/trade-location';

// Utilities
import {extensionApi} from 'better-trading/utilities/extension-api';
import {uniqueId} from 'better-trading/utilities/unique-id';

// Constants
const CONFIG_STORAGE_KEY = 'bookmarks-webdav-config';
const STATE_STORAGE_KEY = 'bookmarks-webdav-state';
const DEFAULT_REMOTE_PATH = 'better-trading/bookmarks.better-trading-backup';
const SNAPSHOT_FORMAT = 'better-trading-bookmarks';
const SNAPSHOT_VERSION = 1;
const AUTO_SYNC_INTERVALS = [0, 3, 15, 30, 60];
const AUTO_SYNC_DEBOUNCE_MS = 2000;
const INITIAL_SYNC_DELAY_MS = 3000;
const MS_PER_MINUTE = 60000;

export interface WebDavConfig {
  enabled: boolean;
  url: string;
  username: string;
  password: string;
  remotePath: string;
  passphrase: string;
  autoSyncMinutes: number;
}

export interface WebDavSyncState {
  deviceId: string;
  localUpdatedAt: string;
  lastObservedLocalHash: string | null;
  lastSyncedLocalHash: string | null;
  lastSyncedRemoteHash: string | null;
  lastSyncedAt: string | null;
  lastSyncResult: string | null;
  lastSyncError: string | null;
  lastLocalBackup: string | null;
  lastLocalBackupAt: string | null;
}

export interface WebDavSyncResult {
  ok: boolean;
  action: string;
  errorCode?: string;
  errorStatus?: number | null;
}

export interface WebDavTestResult {
  ok: boolean;
  exists?: boolean;
  errorCode?: string;
  errorStatus?: number | null;
}

interface BackgroundError {
  code?: string;
  status?: number | null;
  message?: string;
}

interface BackgroundResponse<T> {
  ok: boolean;
  data?: T;
  error?: BackgroundError;
}

interface WebDavGetData {
  exists: boolean;
  snapshot?: BookmarksSyncSnapshot;
  remoteHash?: string;
}

interface WebDavPutData {
  remoteHash: string;
}

const createDefaultConfig = (): WebDavConfig => ({
  enabled: false,
  url: '',
  username: '',
  password: '',
  remotePath: DEFAULT_REMOTE_PATH,
  passphrase: '',
  autoSyncMinutes: 0,
});

const createDefaultState = (): WebDavSyncState => ({
  deviceId: `device-${uniqueId()}`,
  localUpdatedAt: new Date().toISOString(),
  lastObservedLocalHash: null,
  lastSyncedLocalHash: null,
  lastSyncedRemoteHash: null,
  lastSyncedAt: null,
  lastSyncResult: null,
  lastSyncError: null,
  lastLocalBackup: null,
  lastLocalBackupAt: null,
});

const stableStringify = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }

  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }

  return JSON.stringify(value) || 'null';
};

const sha256Hex = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));

  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
};

export default class BookmarksWebDav extends Service {
  @service('bookmarks')
  bookmarks: Bookmarks;

  @service('storage')
  storage: Storage;

  @tracked
  config: WebDavConfig = createDefaultConfig();

  @tracked
  state: WebDavSyncState = createDefaultState();

  @tracked
  isSyncing = false;

  private isApplyingRemote = false;
  private pendingAutoSync = false;
  private autoSyncTimer: number | null = null;
  private autoSyncDebounceTimer: number | null = null;

  get isConfigured(): boolean {
    return this.validateConfig(this.config) === null;
  }

  async initialize(): Promise<void> {
    this.config = this.normalizeConfig(await this.storage.getValue<Partial<WebDavConfig>>(CONFIG_STORAGE_KEY));
    this.state = this.normalizeState(await this.storage.getValue<Partial<WebDavSyncState>>(STATE_STORAGE_KEY));

    // Older saves could be complete but left disabled before the first sync.
    if (
      !this.config.enabled &&
      this.validateConfig(this.config) === null &&
      this.state.lastSyncedAt === null &&
      this.state.lastSyncResult === null
    ) {
      this.config = {...this.config, enabled: true};
      await this.storage.setValue(CONFIG_STORAGE_KEY, this.config);
    }

    await this.persistState();

    this.bookmarks.on('change', this, this.handleBookmarksChange);
    this.restartAutoSyncTimer();
    this.scheduleInitialSyncIfDue();
  }

  validateConfig(config: WebDavConfig): 'url' | 'passphrase' | null {
    const url = String(config.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return 'url';

    if (!String(config.passphrase || '').trim()) return 'passphrase';

    return null;
  }

  async saveConfig(config: WebDavConfig): Promise<void> {
    this.config = this.normalizeConfig(config);
    await this.storage.setValue(CONFIG_STORAGE_KEY, this.config);

    this.restartAutoSyncTimer();
    if (this.config.enabled && this.config.autoSyncMinutes > 0) {
      this.scheduleAutoSync(INITIAL_SYNC_DELAY_MS);
    }
  }

  async testConnection(config: WebDavConfig): Promise<WebDavTestResult> {
    const validation = this.validateConfig(config);
    if (validation) return {ok: false, errorCode: validation};

    try {
      const data = await this.callBackground<{exists: boolean}>('test', config);
      return {ok: true, exists: data.exists};
    } catch (error) {
      const errorInfo = (error || {}) as BackgroundError;
      return {
        ok: false,
        errorCode: errorInfo.code || 'network',
        errorStatus: errorInfo.status ?? null,
      };
    }
  }

  async syncNow(): Promise<WebDavSyncResult> {
    if (!this.config.enabled) return {ok: false, action: 'disabled'};

    const config = {...this.config};
    const validation = this.validateConfig(config);
    if (validation) return {ok: false, action: 'config', errorCode: validation};

    if (this.isSyncing) return {ok: false, action: 'busy'};

    this.isSyncing = true;

    try {
      return await this.performSync(config);
    } catch (error) {
      const errorInfo = (error || {}) as BackgroundError;
      const errorCode = errorInfo.code || 'network';

      this.state = {
        ...this.state,
        lastSyncError: errorCode,
        lastSyncResult: 'error',
      };
      await this.persistState();

      return {
        ok: false,
        action: 'error',
        errorCode,
        errorStatus: errorInfo.status ?? null,
      };
    } finally {
      this.isSyncing = false;
    }
  }

  private async performSync(config: WebDavConfig): Promise<WebDavSyncResult> {
    const localFolders = this.normalizeFolders(await this.bookmarks.fetchAllFoldersWithTrades());
    const localDataHash = await sha256Hex(stableStringify(localFolders));

    if (this.state.lastObservedLocalHash !== localDataHash) {
      this.state = {
        ...this.state,
        localUpdatedAt: new Date().toISOString(),
        lastObservedLocalHash: localDataHash,
      };
      await this.persistState();
    }

    const localSnapshot: BookmarksSyncSnapshot = {
      format: SNAPSHOT_FORMAT,
      version: SNAPSHOT_VERSION,
      updatedAt: this.state.localUpdatedAt,
      deviceId: this.state.deviceId,
      folders: localFolders,
    };

    const remote = await this.callBackground<WebDavGetData>('get', config);

    if (!remote.exists) {
      return this.uploadSnapshot(config, localSnapshot, localDataHash);
    }

    if (!this.isValidSnapshot(remote.snapshot) || !remote.remoteHash) {
      throw {code: 'format'};
    }

    const remoteSnapshot = remote.snapshot;
    const remoteFolders = this.normalizeFolders(remoteSnapshot.folders);
    const remoteDataHash = await sha256Hex(stableStringify(remoteFolders));
    const remoteHash = remote.remoteHash;
    const hasLocalData = localFolders.length > 0;
    const hasRemoteData = remoteFolders.length > 0;
    const isFirstSync = this.state.lastSyncedLocalHash === null || this.state.lastSyncedRemoteHash === null;

    if (isFirstSync) {
      if (!hasLocalData && !hasRemoteData) {
        return this.markUpToDate(localDataHash, remoteHash, remoteSnapshot.updatedAt || this.state.localUpdatedAt);
      }

      if (!hasLocalData && hasRemoteData) {
        return this.applyRemoteSnapshot(remoteSnapshot, remoteFolders, remoteDataHash, remoteHash, null, 'downloaded');
      }

      if (hasLocalData && !hasRemoteData) {
        return this.uploadSnapshot(config, localSnapshot, localDataHash);
      }

      if (localDataHash === remoteDataHash) {
        return this.markUpToDate(localDataHash, remoteHash, remoteSnapshot.updatedAt || this.state.localUpdatedAt);
      }

      // Like magpie's first sync, an existing remote file wins and the local copy is kept as backup.
      return this.applyRemoteSnapshot(
        remoteSnapshot,
        remoteFolders,
        remoteDataHash,
        remoteHash,
        localSnapshot,
        'downloaded'
      );
    }

    const localChanged = localDataHash !== this.state.lastSyncedLocalHash;
    const remoteChanged = remoteHash !== this.state.lastSyncedRemoteHash;

    if (!localChanged && !remoteChanged) {
      return this.markUpToDate(localDataHash, remoteHash, this.state.localUpdatedAt);
    }

    if (localChanged && !remoteChanged) {
      return this.uploadSnapshot(config, localSnapshot, localDataHash);
    }

    if (!localChanged && remoteChanged) {
      return this.applyRemoteSnapshot(remoteSnapshot, remoteFolders, remoteDataHash, remoteHash, null, 'downloaded');
    }

    if (localDataHash === remoteDataHash) {
      return this.markUpToDate(localDataHash, remoteHash, remoteSnapshot.updatedAt || this.state.localUpdatedAt);
    }

    const localTime = Date.parse(this.state.localUpdatedAt);
    const remoteTime = Date.parse(remoteSnapshot.updatedAt || '');
    const remoteWins = !Number.isNaN(remoteTime) && (Number.isNaN(localTime) || remoteTime >= localTime);

    if (remoteWins) {
      return this.applyRemoteSnapshot(
        remoteSnapshot,
        remoteFolders,
        remoteDataHash,
        remoteHash,
        localSnapshot,
        'downloaded'
      );
    }

    return this.uploadSnapshot(config, localSnapshot, localDataHash);
  }

  private async uploadSnapshot(
    config: WebDavConfig,
    snapshot: BookmarksSyncSnapshot,
    localDataHash: string
  ): Promise<WebDavSyncResult> {
    const snapshotToUpload = {...snapshot, updatedAt: this.state.localUpdatedAt};
    const response = await this.callBackground<WebDavPutData>('put', config, {snapshot: snapshotToUpload});

    this.state = {
      ...this.state,
      lastSyncedLocalHash: localDataHash,
      lastSyncedRemoteHash: response.remoteHash,
      lastObservedLocalHash: localDataHash,
      lastSyncedAt: new Date().toISOString(),
      lastSyncResult: 'uploaded',
      lastSyncError: null,
    };
    await this.persistState();

    return {ok: true, action: 'uploaded'};
  }

  private async applyRemoteSnapshot(
    snapshot: BookmarksSyncSnapshot,
    remoteFolders: BookmarksFolderWithTrades[],
    remoteDataHash: string,
    remoteHash: string,
    localSnapshotForBackup: BookmarksSyncSnapshot | null,
    action: string
  ): Promise<WebDavSyncResult> {
    const backupPayload =
      localSnapshotForBackup && localSnapshotForBackup.folders.length > 0
        ? JSON.stringify(localSnapshotForBackup)
        : this.state.lastLocalBackup;

    this.isApplyingRemote = true;
    try {
      await this.bookmarks.replaceAllFoldersWithTrades(remoteFolders);
    } finally {
      this.isApplyingRemote = false;
    }

    this.state = {
      ...this.state,
      lastSyncedLocalHash: remoteDataHash,
      lastSyncedRemoteHash: remoteHash,
      lastObservedLocalHash: remoteDataHash,
      localUpdatedAt: snapshot.updatedAt || new Date().toISOString(),
      lastSyncedAt: new Date().toISOString(),
      lastSyncResult: action,
      lastSyncError: null,
      lastLocalBackup: backupPayload,
      lastLocalBackupAt:
        localSnapshotForBackup && localSnapshotForBackup.folders.length > 0
          ? new Date().toISOString()
          : this.state.lastLocalBackupAt,
    };
    await this.persistState();

    return {ok: true, action};
  }

  private async markUpToDate(localDataHash: string, remoteHash: string, updatedAt: string): Promise<WebDavSyncResult> {
    this.state = {
      ...this.state,
      lastSyncedLocalHash: localDataHash,
      lastSyncedRemoteHash: remoteHash,
      lastObservedLocalHash: localDataHash,
      localUpdatedAt: updatedAt || this.state.localUpdatedAt,
      lastSyncedAt: new Date().toISOString(),
      lastSyncResult: 'up-to-date',
      lastSyncError: null,
    };
    await this.persistState();

    return {ok: true, action: 'up-to-date'};
  }

  private normalizeFolders(folders: BookmarksFolderWithTrades[]): BookmarksFolderWithTrades[] {
    return folders.map((folder) => ({
      id: folder.id,
      title: folder.title || '',
      version: folder.version || ('1' as TradeSiteVersion),
      icon: folder.icon || null,
      archivedAt: folder.archivedAt || null,
      trades: (folder.trades || []).map((trade) => ({
        id: trade.id,
        title: trade.title || '',
        completedAt: trade.completedAt || null,
        location: {
          version: trade.location?.version || ('1' as TradeSiteVersion),
          type: trade.location?.type || '',
          slug: trade.location?.slug || '',
        },
      })),
    }));
  }

  private isValidSnapshot(value: unknown): value is BookmarksSyncSnapshot {
    if (!value || typeof value !== 'object') return false;

    const snapshot = value as Partial<BookmarksSyncSnapshot>;
    if (snapshot.format !== SNAPSHOT_FORMAT || snapshot.version !== SNAPSHOT_VERSION) return false;
    if (!Array.isArray(snapshot.folders)) return false;

    return snapshot.folders.every((folder) => {
      if (!folder || typeof folder !== 'object') return false;

      const candidate = folder as Partial<BookmarksFolderWithTrades>;
      if (!Array.isArray(candidate.trades)) return false;

      return candidate.trades.every((trade) => Boolean(trade && typeof trade === 'object' && trade.location));
    });
  }

  private normalizeConfig(raw: Partial<WebDavConfig> | null): WebDavConfig {
    const defaults = createDefaultConfig();
    if (!raw || typeof raw !== 'object') return defaults;

    const autoSyncMinutes = Number(raw.autoSyncMinutes);
    return {
      enabled: Boolean(raw.enabled),
      url: typeof raw.url === 'string' ? raw.url : defaults.url,
      username: typeof raw.username === 'string' ? raw.username : defaults.username,
      password: typeof raw.password === 'string' ? raw.password : defaults.password,
      remotePath:
        typeof raw.remotePath === 'string' && raw.remotePath.trim() ? raw.remotePath.trim() : defaults.remotePath,
      passphrase: typeof raw.passphrase === 'string' ? raw.passphrase : defaults.passphrase,
      autoSyncMinutes: AUTO_SYNC_INTERVALS.includes(autoSyncMinutes) ? autoSyncMinutes : defaults.autoSyncMinutes,
    };
  }

  private normalizeState(raw: Partial<WebDavSyncState> | null): WebDavSyncState {
    const defaults = createDefaultState();
    if (!raw || typeof raw !== 'object') return defaults;

    return {
      deviceId: raw.deviceId || defaults.deviceId,
      localUpdatedAt: raw.localUpdatedAt || defaults.localUpdatedAt,
      lastObservedLocalHash: raw.lastObservedLocalHash || null,
      lastSyncedLocalHash: raw.lastSyncedLocalHash || null,
      lastSyncedRemoteHash: raw.lastSyncedRemoteHash || null,
      lastSyncedAt: raw.lastSyncedAt || null,
      lastSyncResult: raw.lastSyncResult || null,
      lastSyncError: raw.lastSyncError || null,
      lastLocalBackup: raw.lastLocalBackup || null,
      lastLocalBackupAt: raw.lastLocalBackupAt || null,
    };
  }

  private async persistState(): Promise<void> {
    await this.storage.setValue(STATE_STORAGE_KEY, this.state);
  }

  // eslint-disable-next-line @typescript-eslint/promise-function-async
  private sendBackgroundMessage<T>(payload: object): Promise<BackgroundResponse<T>> {
    return new Promise((resolve) => {
      try {
        extensionApi().runtime.sendMessage(payload, (response: BackgroundResponse<T> | null) => {
          if (response) {
            resolve(response);
          } else {
            resolve({ok: false, error: {code: 'network'}});
          }
        });
      } catch (_error) {
        resolve({ok: false, error: {code: 'network'}});
      }
    });
  }

  private async callBackground<T>(action: string, config: WebDavConfig, extraPayload: object = {}): Promise<T> {
    const response = await this.sendBackgroundMessage<T>({
      query: 'webdav',
      action,
      config: {
        url: config.url,
        username: config.username,
        password: config.password,
        remotePath: config.remotePath || DEFAULT_REMOTE_PATH,
        passphrase: config.passphrase,
      },
      ...extraPayload,
    });

    if (!response.ok || !response.data) {
      throw {
        code: response.error?.code || 'network',
        status: response.error?.status ?? null,
      };
    }

    return response.data;
  }

  private restartAutoSyncTimer(): void {
    if (this.autoSyncTimer !== null) {
      window.clearInterval(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }

    if (!this.config.enabled || this.config.autoSyncMinutes <= 0) return;

    this.autoSyncTimer = window.setInterval(() => {
      this.triggerAutoSync();
    }, this.config.autoSyncMinutes * MS_PER_MINUTE);
  }

  private scheduleInitialSyncIfDue(): void {
    if (!this.config.enabled || this.config.autoSyncMinutes <= 0) return;

    const intervalMs = this.config.autoSyncMinutes * MS_PER_MINUTE;
    const lastSynced = this.state.lastSyncedAt ? Date.parse(this.state.lastSyncedAt) : Number.NaN;
    const isDue = Number.isNaN(lastSynced) || Date.now() - lastSynced >= intervalMs;

    if (isDue) this.scheduleAutoSync(INITIAL_SYNC_DELAY_MS);
  }

  private scheduleAutoSync(delayMs: number): void {
    if (this.autoSyncDebounceTimer !== null) {
      window.clearTimeout(this.autoSyncDebounceTimer);
    }

    this.autoSyncDebounceTimer = window.setTimeout(() => {
      this.autoSyncDebounceTimer = null;
      this.triggerAutoSync();
    }, delayMs);
  }

  private triggerAutoSync(): void {
    if (this.isSyncing) {
      this.pendingAutoSync = true;
      return;
    }

    this.syncNow()
      .then(() => {
        if (this.pendingAutoSync) {
          this.pendingAutoSync = false;
          this.triggerAutoSync();
        }
      })
      .catch(() => undefined);
  }

  private handleBookmarksChange(): void {
    if (this.isApplyingRemote) return;
    if (!this.config.enabled || this.config.autoSyncMinutes <= 0) return;

    this.scheduleAutoSync(AUTO_SYNC_DEBOUNCE_MS);
  }
}

declare module '@ember/service' {
  interface Registry {
    'bookmarks/webdav': BookmarksWebDav;
  }
}
