import { beforeEach, describe, expect, mock, test } from "bun:test";

const builtMenus: Array<{ template: unknown[]; popup: ReturnType<typeof mock> }> = [];

mock.module("Main/Logger", () => ({
  logger: { error: mock(), warn: mock(), info: mock(), debug: mock() },
}));

mock.module("Main/Storage", () => ({
  storage: {
    settings: {
      app: { panelHeight: 40 },
    },
  },
}));

mock.module("electron", () => ({
  app: {
    emit: mock(),
  },
  shell: {
    openExternal: mock(),
  },
  clipboard: {
    writeText: mock(),
  },
  Menu: {
    buildFromTemplate: mock((template: unknown[]) => {
      const menu = { template, popup: mock() };
      builtMenus.push(menu);
      return menu;
    }),
  },
}));

import { Menu } from "electron";
import MenuManager from "Main/Ui/MenuManager";

describe("MenuManager", () => {
  let menuManager: MenuManager;

  beforeEach(() => {
    builtMenus.length = 0;
    (Menu.buildFromTemplate as any).mockClear();
    menuManager = new MenuManager();
  });

  test("getMenuIfChanged deduplicates identical menu states (e.g. frequent updateFullscreenMenuState)", () => {
    const state: Menu.State = {
      recentClosedTabsMenuData: [],
      actionCheckedState: { "close-tab": true },
      pluginMenuData: [
        { type: "normal", name: "Run Plugin", menuAction: { type: "run" }, disabled: false },
      ],
    };

    const first = menuManager.getMenuIfChanged(1, state);
    expect(first).not.toBeNull();
    expect(Menu.buildFromTemplate).toHaveBeenCalledTimes(1);

    // Same rendered inputs (even with extra unrelated Figma fields) -> no rebuild
    const second = menuManager.getMenuIfChanged(1, {
      ...state,
      actionCheckedState: { "close-tab": true, "zoom-in": true, undo: false },
      extraNoise: 123,
    });
    expect(second).toBeNull();
    expect(Menu.buildFromTemplate).toHaveBeenCalledTimes(1);

    // Plugin list changes -> rebuilds
    const third = menuManager.getMenuIfChanged(1, {
      ...state,
      pluginMenuData: [
        { type: "normal", name: "Other Plugin", menuAction: { type: "other" }, disabled: false },
      ],
    });
    expect(third).not.toBeNull();
    expect(Menu.buildFromTemplate).toHaveBeenCalledTimes(2);

    // Recently closed tabs changes -> rebuilds
    const fourth = menuManager.getMenuIfChanged(1, {
      ...state,
      pluginMenuData: [
        { type: "normal", name: "Other Plugin", menuAction: { type: "other" }, disabled: false },
      ],
      recentClosedTabsMenuData: [{ title: "Closed File", url: "https://www.figma.com/design/a" }],
    });
    expect(fourth).not.toBeNull();
    expect(Menu.buildFromTemplate).toHaveBeenCalledTimes(3);
  });

  test("tracks menus per window so openMainMenuHandler pops up the clicked window's menu", () => {
    const menuA = menuManager.getMenuIfChanged(1, {
      actionCheckedState: { "close-tab": false },
    }) as any;
    const menuB = menuManager.getMenuIfChanged(2, {
      actionCheckedState: { "close-tab": true },
    }) as any;

    expect(menuA).not.toBe(menuB);

    const winA = {
      id: 1,
      isDestroyed: () => false,
      getBounds: () => ({ x: 0, y: 0, width: 1200, height: 900 }),
    } as any;
    const winB = {
      id: 2,
      isDestroyed: () => false,
      getBounds: () => ({ x: 0, y: 0, width: 1200, height: 900 }),
    } as any;

    menuManager.openMainMenuHandler(winA, null);
    expect(menuA.popup).toHaveBeenCalledTimes(1);
    expect(menuB.popup).not.toHaveBeenCalled();

    menuManager.openMainMenuHandler(winB, null);
    expect(menuB.popup).toHaveBeenCalledTimes(1);
  });

  test("setTabMenu keeps only pluginMenuData and preserves it across partial updates", () => {
    const plugins: Menu.MenuItem[] = [
      { type: "normal", name: "My Plugin", menuAction: { type: "p" }, disabled: false },
    ];
    menuManager.setTabMenu(1, 1001, {
      pluginMenuData: plugins,
      actionCheckedState: { zoom: true },
    });
    expect(menuManager.getTabMenu(1, 1001)).toEqual({ pluginMenuData: plugins });

    // Partial update without pluginMenuData leaves stored pluginMenuData intact
    menuManager.setTabMenu(1, 1001, { actionCheckedState: { zoom: false } });
    expect(menuManager.getTabMenu(1, 1001)).toEqual({ pluginMenuData: plugins });

    menuManager.deleteTabMenu(1, 1001);
    expect(menuManager.getTabMenu(1, 1001)).toBeUndefined();
  });

  test("deleteWindow clears both cached window menu and tab menus", () => {
    menuManager.setTabMenu(1, 1001, {
      pluginMenuData: [{ type: "normal", name: "P", menuAction: { type: "p" }, disabled: false }],
    });
    menuManager.getMenuIfChanged(1, { actionCheckedState: { "close-tab": true } });
    expect(Menu.buildFromTemplate).toHaveBeenCalledTimes(1);

    menuManager.deleteWindow(1);

    expect(menuManager.getTabMenu(1, 1001)).toBeUndefined();
    // Re-building for the same id is no longer deduplicated against the deleted window
    expect(
      menuManager.getMenuIfChanged(1, { actionCheckedState: { "close-tab": true } }),
    ).not.toBeNull();
    expect(Menu.buildFromTemplate).toHaveBeenCalledTimes(2);
  });
});
