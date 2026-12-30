import { Injectable, NgZone } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { MatDialog } from '@angular/material/dialog';
import { Observable, of } from 'rxjs';
import { catchError, finalize, map, switchMap } from 'rxjs/operators';
import { AppConfig } from '../../app.config';
import { AppStorageService } from '../../app.storage.service';
import { MessageService } from '../../shared/components/message/message.service';
import { TranslationsService } from '../../shared/translations/translations.service';
import { CommonFunctionsService } from './common-settings/common-functions.service';
import { VersionImageService } from './common-settings/version-image.service';
import { MenuService } from './menu.service';
import { MetaDataService } from './meta-data.service';
import { OrderService } from './order.service';

/**
 * The server filters the menu by day and hour only when the menu is requested.
 * A page that stays open keeps showing (and selling) the menu of the moment it
 * was loaded. This service reloads a menu that got old and removes from the
 * cart whatever is not in the current menu any more.
 */
@Injectable()
export class MenuFreshnessService {

  // The server also filters by hours, so the menu gets old within the same day too.
  private static readonly MAX_MENU_AGE_MS = 30 * 60 * 1000;
  // After a failed reload, wait before trying again on the next focus / navigation.
  private static readonly RETRY_DELAY_MS = 60 * 1000;

  private static readonly DEFAULT_TEXTS = {
    he: {
      MENU_REFRESH_ITEMS_REMOVED_HEADER: 'ההזמנה עודכנה',
      MENU_REFRESH_ITEMS_REMOVED: 'הפריטים הבאים אינם זמינים כעת והוסרו מההזמנה:'
    },
    en: {
      MENU_REFRESH_ITEMS_REMOVED_HEADER: 'Your order was updated',
      MENU_REFRESH_ITEMS_REMOVED: 'The following items are not available now and were removed from your order:'
    }
  };

  private isRefreshing = false;
  private lastFailedAt = 0;
  private isStarted = false;

  constructor(private router: Router,
              private ngZone: NgZone,
              private matDialog: MatDialog,
              private menuService: MenuService,
              private metaDataService: MetaDataService,
              private orderService: OrderService,
              private appStorageService: AppStorageService,
              private imageVersionService: VersionImageService,
              private commonFunctionsService: CommonFunctionsService,
              private translationsService: TranslationsService,
              private messageService: MessageService) {}

  /** Starts watching for the customer coming back to a menu page that got old. */
  public start() {
    if (this.isStarted) {
      return;
    }
    this.isStarted = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        this.ngZone.run(() => this.refreshMenuPageIfStale());
      }
    });
    window.addEventListener('focus', () => {
      this.ngZone.run(() => this.refreshMenuPageIfStale());
    });
    this.router.events.subscribe((event) => {
      if (event instanceof NavigationEnd) {
        this.refreshMenuPageIfStale();
      }
    });
  }

  public isMenuStale(): boolean {
    const loadedAt = this.appStorageService.menuLoadedAt;
    if (!this.appStorageService.isMenuWasLoaded || !loadedAt) {
      return false;
    }
    const now = new Date();
    if (new Date(loadedAt).toDateString() !== now.toDateString()) {
      return true;
    }
    return now.getTime() - loadedAt > MenuFreshnessService.MAX_MENU_AGE_MS;
  }

  /**
   * Reloads the menu when it is old, then removes from the cart everything that
   * is not in the menu. Emits the names of the removed items.
   * Errors when the menu could not be reloaded - the cart is left untouched then.
   */
  public ensureFreshMenuAndValidCart(): Observable<string[]> {
    return this.reloadMenuIfStale().pipe(map(() => this.removeUnavailableFromCart()));
  }

  public displayRemovedItemsMessage(removedNames: string[], callback?) {
    this.messageService.displayPopupMessage({
      header: this.translateOrDefault('MENU_REFRESH_ITEMS_REMOVED_HEADER'),
      message: this.translateOrDefault('MENU_REFRESH_ITEMS_REMOVED') + ' ' +
        removedNames.filter((name) => !!name).join(', '),
      icon: '../../../assets/images/items/important-message.svg',
      withoutTimeout: true
    }, callback);
  }

  // The translations come from the server (Localization/GetI18ForIframe). Until
  // these keys are added there, translate() gives the key back - use the text here.
  private translateOrDefault(key: string): string {
    const translated = this.translationsService.translate(key);
    if (translated !== key) {
      return translated;
    }
    const texts = this.translationsService.language() === 'he'
      ? MenuFreshnessService.DEFAULT_TEXTS.he : MenuFreshnessService.DEFAULT_TEXTS.en;
    return texts[key] || key;
  }

  // Automatic reload is done on the menu page only: on the order page a payment
  // may be in progress, and there the cart is checked when the customer continues.
  private refreshMenuPageIfStale() {
    if (this.isRefreshing || !this.isOnMenuPage() || !this.isMenuStale()) {
      return;
    }
    if (Date.now() - this.lastFailedAt < MenuFreshnessService.RETRY_DELAY_MS) {
      return;
    }
    this.ensureFreshMenuAndValidCart().subscribe((removedNames) => {
      if (!this.isOnMenuPage()) {
        return;
      }
      // Popups that are open show items of the old menu
      this.matDialog.closeAll();
      this.reloadCurrentRoute(() => {
        if (removedNames.length > 0) {
          this.displayRemovedItemsMessage(removedNames);
        }
      });
    }, () => {
      this.lastFailedAt = Date.now();
    });
  }

  private isOnMenuPage(): boolean {
    const path = (this.router.url || '').split('?')[0];
    return /\/menu$/.test(path);
  }

  private reloadCurrentRoute(callback) {
    const previousShouldReuseRoute = this.router.routeReuseStrategy.shouldReuseRoute;
    const previousOnSameUrlNavigation = this.router.onSameUrlNavigation;
    const restore = () => {
      this.router.routeReuseStrategy.shouldReuseRoute = previousShouldReuseRoute;
      this.router.onSameUrlNavigation = previousOnSameUrlNavigation;
      callback();
    };
    this.router.routeReuseStrategy.shouldReuseRoute = () => false;
    this.router.onSameUrlNavigation = 'reload';
    this.router.navigateByUrl(this.router.url).then(restore, restore);
  }

  private reloadMenuIfStale(): Observable<boolean> {
    const order = this.orderService.getOrder();
    if (!this.isMenuStale() || !order || !order.BranchId) {
      return of(false);
    }
    const lang = this.translationsService.language();
    // Same choice the menu page makes: an order for another date gets the menu of that date
    const menuRequest = order.IsFutureOrder && order.FutureDateModel != undefined && order.FutureDateModel != null
      ? this.menuService.getFutureMenuForBranch(order.BranchId, this.appStorageService.orderType,
          order.FutureDateModel.DayOfWeekId, order.FutureDate, order.FutureTime, lang)
      : this.menuService.getMenuForBranch(order.BranchId, this.appStorageService.orderType,
          AppConfig.configSettings.checkItemsByTime, lang);

    this.isRefreshing = true;
    return menuRequest.pipe(
      switchMap((menu) => {
        if (!this.isUsableMenu(menu)) {
          throw new Error('Menu reload returned no menu');
        }
        return this.metaDataService.getCombosForBranch(order.BranchId, this.appStorageService.orderType).pipe(
          // The menu loaders go on without combos when they fail to load; the old ones are kept
          catchError(() => of(undefined)),
          map((combos) => {
            this.storeMenu(menu, combos);
            return true;
          })
        );
      }),
      finalize(() => { this.isRefreshing = false; })
    );
  }

  // An answer without any category and pizza is treated as a failed load,
  // so that a bad answer never empties the cart.
  private isUsableMenu(menu): boolean {
    if (!menu || !Array.isArray(menu.categories)) {
      return false;
    }
    return menu.categories.length > 0 || (Array.isArray(menu.pizzas) && menu.pizzas.length > 0);
  }

  private storeMenu(menu, combos) {
    this.imageVersionService.updateImageUrlsOfMenu(menu);
    this.appStorageService.backResultMenu = this.commonFunctionsService.deepCopy(menu);
    this.appStorageService.isMenuWasLoaded = true;
    this.appStorageService.categories = menu.categories;
    this.appStorageService.clubMembershipCategories = menu.clubMembershipCategories;
    this.markClubMembershipBenefitItems(menu.clubMembershipCategories);
    this.appStorageService.pizzas = menu.pizzas;
    this.appStorageService.pizzaToppings = menu.pizzaToppings;
    this.appStorageService.startingPage = menu.startingPage;

    if (combos !== undefined) {
      this.imageVersionService.updateImageUrlsOfCombo(combos);
      this.appStorageService.backResultCombo = this.commonFunctionsService.deepCopy(combos);
      this.appStorageService.combos = combos;
    }
  }

  private markClubMembershipBenefitItems(clubMembershipCategories) {
    if (!clubMembershipCategories) {
      return;
    }
    const isCategory = (cat, key: string) =>
      cat.Name == this.translationsService.translate(key) || cat.Name == key;
    clubMembershipCategories.forEach((cat) => {
      const isJoin = isCategory(cat, 'CM_JOIN');
      const isBirthday = isCategory(cat, 'CM_BIRTHDAY');
      const isAnniversary = isCategory(cat, 'CM_ANNIVERSARY');
      if (!(isJoin || isBirthday || isAnniversary) || !cat.Items) {
        return;
      }
      cat.Items.forEach((item) => {
        if (isJoin) { item.IsJoinBenefitItem = true; }
        if (isBirthday) { item.IsBDayBenefitItem = true; }
        if (isAnniversary) { item.IsAnnBenefitItem = true; }
        item.isFreeMembershipBenefit = true;
      });
    });
  }

  /**
   * Removes from the cart the items, pizzas and combos that are not in the menu
   * held in the storage. Only what was chosen from the menu itself is checked:
   * scratch coupon, bonus and club member items come from other sources.
   */
  private removeUnavailableFromCart(): string[] {
    const order: any = this.orderService.getOrder();
    const categories: any[] = this.appStorageService.categories;
    if (!order || !this.appStorageService.isMenuWasLoaded || !Array.isArray(categories)) {
      return [];
    }

    const itemIds = {};
    const addItems = (cats: any[]) => {
      (cats || []).forEach((cat) => {
        ((cat && cat.Items) || []).forEach((item) => { itemIds[item.Id] = true; });
      });
    };
    addItems(categories);
    addItems(this.appStorageService.clubMembershipCategories);

    const pizzaIds = {};
    (this.appStorageService.pizzas || []).forEach((pizza: any) => { pizzaIds[pizza.Id] = true; });
    // A pizza is not always sold from the pizzas list: a category can hold its own
    // pizzas (cat.Pizzas), and those are in the menu just like the ones in the list.
    const addCategoryPizzas = (cats: any[]) => {
      (cats || []).forEach((cat) => {
        ((cat && cat.Pizzas) || []).forEach((pizza: any) => { pizzaIds[pizza.Id] = true; });
      });
    };
    addCategoryPizzas(categories);
    addCategoryPizzas(this.appStorageService.clubMembershipCategories);

    const combos: any[] = this.appStorageService.combos;
    const comboIds = {};
    if (Array.isArray(combos)) {
      combos.forEach((combo) => { comboIds[combo.Id] = true; });
    }

    const hasId = (id) => id !== undefined && id !== null;
    const isFromOtherSource = (entry) => entry.IsScratchCoupon || entry.IsBonus || entry.IsClubMemberItem ||
      entry.IsAnnBenefitItem || entry.IsBDayBenefitItem || entry.IsJoinBenefitItem;
    const removedNames: string[] = [];
    const keep = (entry, isInMenu: boolean, name: string) => {
      if (isInMenu) {
        return true;
      }
      removedNames.push(name || '');
      return false;
    };

    if (Array.isArray(order.OrderItems)) {
      order.OrderItems = order.OrderItems.filter((orderItem) =>
        keep(orderItem,
          !hasId(orderItem.ItemId) || isFromOtherSource(orderItem) || !!itemIds[orderItem.ItemId],
          orderItem.Name || orderItem.ItemName));
    }
    if (Array.isArray(order.OrderPizzas)) {
      // A pizza is sold from the pizzas list or as an item of a category
      order.OrderPizzas = order.OrderPizzas.filter((orderPizza) =>
        keep(orderPizza,
          !hasId(orderPizza.PizzaId) || isFromOtherSource(orderPizza) ||
            !!pizzaIds[orderPizza.PizzaId] || !!itemIds[orderPizza.PizzaId],
          orderPizza.ItemName || (orderPizza.FullPizza && orderPizza.FullPizza.Name)));
    }
    // Combos are checked only when the combos list is known
    if (Array.isArray(order.OrderCombos) && Array.isArray(combos)) {
      order.OrderCombos = order.OrderCombos.filter((orderCombo) =>
        keep(orderCombo,
          !hasId(orderCombo.ComboId) || isFromOtherSource(orderCombo) || !!comboIds[orderCombo.ComboId],
          orderCombo.Name || orderCombo.ItemName));
    }

    if (removedNames.length > 0) {
      this.orderService.recalculateSum();
    }
    return removedNames;
  }

}
