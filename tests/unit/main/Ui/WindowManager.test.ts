import { describe, expect, test, mock, beforeEach } from "bun:test";

// Mock dependencies before anything else
mock.module("electron-log/main", () => ({
  default: { initialize: mock(), error: mock(), warn: mock(), info: mock(), debug: mock() },
}));

mock.module("Main/Logger", () => ({
  logger: { error: mock(), warn: mock(), info: mock(), debug: mock() },
}));

mock.module("Main/Storage", () => ({
  storage: {
    settings: {
      app: {
        recentlyClosedTabs: [],
        figmaTheme: "dark",
        saveLastOpenedTabs: true,
        windowsState: {},
      },
    },
  },
}));

mock.module("Main/Theme", () => ({
  refreshSystemTheme: mock(() => Promise.resolve(false)),
  getResolvedFigmaTheme: mock(() => "dark"),
  isFigmaThemePreference: mock(() => true),
}));

mock.module("electron", () => ({
  app: {
    getPath: () => "/tmp",
    emit: mock(),
    getVersion: () => "0.0.0",
    getName: () => "test",
    on: mock(),
  },
  Menu: {
    buildFromTemplate: mock((template: unknown[]) => ({ template, popup: mock() })),
  },
  shell: { openExternal: mock() },
  nativeTheme: { on: mock(), shouldUseDarkColors: false },
  clipboard: { readText: mock(), writeText: mock() },
  ipcMain: { on: mock(), off: mock(), handle: mock(), removeHandler: mock() },
}));

import { app, Menu } from "electron";
import { storage } from "Main/Storage";
import WindowManager from "Main/Ui/WindowManager";

describe("WindowManager.setUserIdOnAllWindows", () => {
  let windowManager: WindowManager;

  beforeEach(() => {
    windowManager = new WindowManager();
  });

  test("calls setUserId on every registered window, not just the first or last", () => {
    const windows = (windowManager as any).windows as Map<number, any>;

    const windowA = { setUserId: mock() };
    const windowB = { setUserId: mock() };
    const windowC = { setUserId: mock() };
    windows.set(1, windowA);
    windows.set(2, windowB);
    windows.set(3, windowC);

    windowManager.setUserIdOnAllWindows("user-42");

    expect(windowA.setUserId).toHaveBeenCalledWith("user-42", undefined);
    expect(windowB.setUserId).toHaveBeenCalledWith("user-42", undefined);
    expect(windowC.setUserId).toHaveBeenCalledWith("user-42", undefined);
  });

  test("passes the source webContents on so its tab is not reloaded a second time", () => {
    const windows = (windowManager as any).windows as Map<number, any>;
    const windowA = { setUserId: mock() };
    windows.set(1, windowA);

    windowManager.setUserIdOnAllWindows("user-42", 77);

    expect(windowA.setUserId).toHaveBeenCalledWith("user-42", 77);
  });
});

test("voice and microphone IPC resolve the sending window, not the focused window", () => {
  const manager = new WindowManager() as any;
  const owner = {
    isDestroyed: false,
    allWebContentsIds: [71],
    getTabByWebContentsId: (id: number) => (id === 71 ? { id: 1001 } : undefined),
    setIsInVoiceCall: mock(),
    setUsingMicrophone: mock(),
  };
  manager.windows.set(1, owner);
  manager.windows.set(2, { isDestroyed: false, allWebContentsIds: [72] });
  manager.lastFocusedwindowId = 2;
  manager.setIsInVoiceCall({ sender: { id: 71 } }, true);
  manager.setUsingMicrophone({ sender: { id: 71 } }, false);
  expect(owner.setIsInVoiceCall).toHaveBeenCalledWith(1001, true);
  expect(owner.setUsingMicrophone).toHaveBeenCalledWith(1001, false);
});

describe("Issue #103: destroyed window resilience, WM close lifecycle & menu deduplication", () => {
  const makeMockWindow = (
    id: number,
    wcIds: number[],
    opts: {
      destroyed?: boolean;
      focusedTabWcId?: number;
      tabs?: Array<{ id: number; wcId: number }>;
      stateTabs?: Types.SavedTab[];
    } = {},
  ) => {
    const tabs = opts.tabs ?? [];
    const win: any = {
      id,
      isDestroyed: opts.destroyed ?? false,
      get allWebContentsIds() {
        if (this.isDestroyed) {
          throw new TypeError("Object has been destroyed");
        }
        return wcIds;
      },
      getTabByWebContentsId: (wcId: number) => tabs.find((t) => t.wcId === wcId),
      isFocusedTab: (wcId: number) => wcId === opts.focusedTabWcId,
      getMenuTarget: () => {
        const focused = tabs.find((t) => t.wcId === opts.focusedTabWcId);
        return focused ? { tabId: focused.id, closeTabEnabled: true } : { closeTabEnabled: false };
      },
      setMenu: mock(),
      teardown: mock(),
      close: mock(),
      flushSettings: mock(() => Promise.resolve()),
      sortTabs: mock(),
      getTabInfo: (tabId: number) => ({
        id: tabId,
        title: `File ${tabId}`,
        url: `https://www.figma.com/design/${tabId}`,
      }),
      closeTab: mock(),
      tabWasClosed: mock(),
      addTab: mock(),
      getState: () => ({
        windowId: id,
        x: 0,
        y: 0,
        width: 1200,
        height: 900,
        isMaximized: false,
        lastActiveTabPath: "",
        hasOpenedCommunityTab: false,
        userId: "",
        tabs: opts.stateTabs ?? [],
        tabGroups: [] as Types.TabGroup[],
      }),
    };
    return win;
  };

  beforeEach(() => {
    (app.emit as any).mockClear();
    (Menu.buildFromTemplate as any).mockClear();
    storage.settings.app.windowsState = {};
    storage.settings.app.recentlyClosedTabs = [];
  });

  test("getWindowByWebContentsId skips a destroyed first window and finds the live window behind it", () => {
    const manager = new WindowManager() as any;
    const dead = makeMockWindow(1, [10], { destroyed: true });
    const live = makeMockWindow(2, [20, 21]);
    manager.windows.set(1, dead);
    manager.windows.set(2, live);

    expect(manager.getWindowByWebContentsId(21)).toBe(live);
    expect(manager.getWindowByWebContentsId(999)).toBeUndefined();
  });

  test("updateFullscreenMenuState guards against unknown windows and non-tab senders", () => {
    const manager = new WindowManager() as any;
    const live = makeMockWindow(2, [20, 21], {
      focusedTabWcId: 21,
      tabs: [{ id: 1001, wcId: 21 }],
    });
    manager.windows.set(2, live);

    // Unknown sender (e.g. closing view) -> must not throw
    expect(() =>
      manager.updateFullscreenMenuState({ sender: { id: 999 } }, { actionCheckedState: {} }),
    ).not.toThrow();
    // Window's own panel/warm tab (not a registered file tab) -> ignored, no setMenu
    expect(() =>
      manager.updateFullscreenMenuState({ sender: { id: 20 } }, { actionCheckedState: {} }),
    ).not.toThrow();
    expect(live.setMenu).not.toHaveBeenCalled();
  });

  test("updateFullscreenMenuState skips setMenu for background tabs and deduplicates unchanged zoom/selection bursts", () => {
    const manager = new WindowManager() as any;
    const live = makeMockWindow(1, [10, 11, 12], {
      focusedTabWcId: 11,
      tabs: [
        { id: 1001, wcId: 11 },
        { id: 1002, wcId: 12 },
      ],
    });
    manager.windows.set(1, live);

    const pluginA: Menu.MenuItem[] = [
      { type: "normal", name: "Plugin A", menuAction: { type: "a" }, disabled: false },
    ];
    const pluginB: Menu.MenuItem[] = [
      { type: "normal", name: "Plugin B", menuAction: { type: "b" }, disabled: false },
    ];

    // Background tab sends plugin menu -> stored, but does NOT overwrite focused tab's menu
    manager.updateFullscreenMenuState({ sender: { id: 12 } }, { pluginMenuData: pluginB });
    expect(live.setMenu).not.toHaveBeenCalled();

    // Focused tab sends initial state -> builds & sets menu once
    manager.updateFullscreenMenuState(
      { sender: { id: 11 } },
      { pluginMenuData: pluginA, actionCheckedState: { zoom: true } },
    );
    expect(live.setMenu).toHaveBeenCalledTimes(1);

    // 50 rapid zoom/selection updates with unchanged pluginMenuData -> 0 extra setMenu calls
    for (let i = 0; i < 50; i++) {
      manager.updateFullscreenMenuState(
        { sender: { id: 11 } },
        { actionCheckedState: { zoom: i % 2 === 0 } },
      );
    }
    expect(live.setMenu).toHaveBeenCalledTimes(1);

    // Switching focus to tab 1002 uses the stored pluginB menu and rebuilds once
    manager.needUpdateMenu(1, 1002);
    expect(live.setMenu).toHaveBeenCalledTimes(2);
  });

  test("onWindowClosed (WM close) tears down views, removes the window, updates focus, and preserves last-window state", () => {
    const manager = new WindowManager() as any;
    const w1 = makeMockWindow(1, [10], {
      stateTabs: [{ title: "A", url: "https://www.figma.com/design/AAA/a" }],
    });
    const w2 = makeMockWindow(2, [20], {
      stateTabs: [{ title: "B", url: "https://www.figma.com/design/BBB/b" }],
    });
    manager.windows.set(1, w1);
    manager.windows.set(2, w2);
    manager.lastFocusedwindowId = 1;

    // Closing window 1 while window 2 is still open
    manager.onWindowClosed(1);
    expect(w1.teardown).toHaveBeenCalledTimes(1);
    expect(manager.windows.has(1)).toBe(false);
    expect(manager.lastFocusedwindowId).toBe(2);
    expect(storage.settings.app.windowsState).toEqual({}); // not last window yet

    // Closing the last window snapshots its state BEFORE removing it from the Map
    manager.onWindowClosed(2);
    expect(w2.teardown).toHaveBeenCalledTimes(1);
    expect(manager.windows.size).toBe(0);
    expect(storage.settings.app.windowsState[2]?.tabs).toEqual([
      { title: "B", url: "https://www.figma.com/design/BBB/b" },
    ]);

    // A duplicate closed event is a clean no-op
    manager.onWindowClosed(2);
    expect(w2.teardown).toHaveBeenCalledTimes(1);
  });

  test("onWindowClosed during app quit does not overwrite multi-window windowsState with the last window", () => {
    const manager = new WindowManager() as any;
    const w1 = makeMockWindow(1, [10], {
      stateTabs: [{ title: "A", url: "https://www.figma.com/design/AAA/a" }],
    });
    const w2 = makeMockWindow(2, [20], {
      stateTabs: [{ title: "B", url: "https://www.figma.com/design/BBB/b" }],
    });
    manager.windows.set(1, w1);
    manager.windows.set(2, w2);

    // App.quitApp() saves all windows and marks quitting before app.quit() closes windows one by one
    manager.saveState();
    manager.markQuitting();

    manager.onWindowClosed(1);
    manager.onWindowClosed(2);

    expect(Object.keys(storage.settings.app.windowsState).sort()).toEqual(["1", "2"]);
  });

  test("handlerWindowClose closes the sending window, not lastFocusedwindowId", async () => {
    const manager = new WindowManager() as any;
    const w1 = makeMockWindow(1, [10]);
    const w2 = makeMockWindow(2, [20]);
    manager.windows.set(1, w1);
    manager.windows.set(2, w2);
    manager.lastFocusedwindowId = 2;

    manager.handlerWindowClose({ sender: { id: 10 } }, []);
    await Promise.resolve();

    expect(w1.close).toHaveBeenCalledTimes(1);
    expect(w2.close).not.toHaveBeenCalled();
    expect(manager.windows.has(1)).toBe(false);
    expect(manager.windows.has(2)).toBe(true);

    // Unknown sender does NOT fall back to closing lastFocusedwindowId
    manager.handlerWindowClose({ sender: { id: 999 } }, []);
    await Promise.resolve();
    expect(w2.close).not.toHaveBeenCalled();
    expect(manager.windows.has(2)).toBe(true);
  });

  test("closing or reopening a tab refreshes Recently Closed Tabs on all open windows", () => {
    const manager = new WindowManager() as any;
    const w1 = makeMockWindow(1, [10, 11], {
      focusedTabWcId: 11,
      tabs: [{ id: 1001, wcId: 11 }],
    });
    const w2 = makeMockWindow(2, [20, 21], {
      focusedTabWcId: 21,
      tabs: [{ id: 2001, wcId: 21 }],
    });
    manager.windows.set(1, w1);
    manager.windows.set(2, w2);

    // Prime menus on both windows
    manager.needUpdateMenu(1, 1001);
    manager.needUpdateMenu(2, 2001);
    w1.setMenu.mockClear();
    w2.setMenu.mockClear();

    // Closing a tab in window 1 updates menus on BOTH window 1 and window 2
    manager.handleCloseTab(w1, 1001);
    expect(w1.setMenu).toHaveBeenCalledTimes(1);
    expect(w2.setMenu).toHaveBeenCalledTimes(1);

    w1.setMenu.mockClear();
    w2.setMenu.mockClear();

    // Reopening from window 2 updates menus on BOTH windows again
    manager.reopenClosedTabFromMenu(2);
    expect(w1.setMenu).toHaveBeenCalledTimes(1);
    expect(w2.setMenu).toHaveBeenCalledTimes(1);
  });
});
