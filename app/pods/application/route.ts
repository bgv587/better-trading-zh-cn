// Vendor
import Route from '@ember/routing/route';
import {inject as service} from '@ember/service';

// Types
import ItemResults from 'better-trading/services/item-results';
import IntlService from 'ember-intl/services/intl';
import Bookmarks from 'better-trading/services/bookmarks';
import BookmarksWebdav from 'better-trading/services/bookmarks/webdav';
import Storage from 'better-trading/services/storage';
import TradeLocation from 'better-trading/services/trade-location';
import PageTitle from 'better-trading/services/page-title';

// Utilities
import {scheduleModFilteringInjection} from 'better-trading/utilities/inject-mod-filtering';

// Constants
const DEFAULT_LOCALE = 'en';
const CHINESE_LOCALE = 'zh-cn';

const detectLocale = (): string => {
  let languages: readonly string[] = [];
  if (typeof navigator !== 'undefined') {
    languages = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language];
  }

  const hasChinese = languages.some((language) => /^zh\b/i.test(language || ''));
  return hasChinese ? CHINESE_LOCALE : DEFAULT_LOCALE;
};

export default class ApplicationRoute extends Route {
  @service('bookmarks')
  bookmarks: Bookmarks;

  @service('bookmarks/webdav')
  bookmarksWebdav: BookmarksWebdav;

  @service('intl')
  intl: IntlService;

  @service('item-results')
  itemResults: ItemResults;

  @service('storage')
  storage: Storage;

  @service('trade-location')
  tradeLocation: TradeLocation;

  @service('page-title')
  pageTitle: PageTitle;

  async beforeModel() {
    this.intl.setLocale(detectLocale());
    await this.itemResults.initialize();
    this.tradeLocation.initialize();
    await this.storage.initialize();
    await this.bookmarksWebdav.initialize();
    await this.pageTitle.initialize();
    scheduleModFilteringInjection();
  }
}
