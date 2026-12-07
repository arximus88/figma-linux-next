import { expect, test } from "@playwright/test";
import { findPanelPage, openTab, stripTabs } from "./helpers/app";
import { closeApp, launchApp } from "./helpers/launch";

const MENU_WIDTH = 330; // Const MENU_WIDTH

/**
 * Replace a BrowserWindow method with a call counter. Minimize and maximize
 * are the window manager's job, and the suite runs on a bare xvfb with none —
 * the X server ignores both. What the app owns is the wiring from the panel
 * button to the BrowserWindow call, so that is what gets recorded.
 */
async function countCalls(handle: Awaited<ReturnType<typeof launchApp>>, method: string) {
  await handle.app.evaluate(({ BrowserWindow }, name) => {
    const win = BrowserWindow.getAllWindows()[0] as any;
    (globalThis as any).__calls = 0;
    win[name] = () => {
      (globalThis as any).__calls++;
    };
  }, method);
  return () => handle.app.evaluate(() => (globalThis as any).__calls as number);
}

test.describe("Window controls", () => {
  for (const [button, method] of [
    ["Minimize", "minimize"],
    ["Maximize", "maximize"],
  ] as const) {
    test(`the ${button} button calls BrowserWindow.${method}`, async () => {
      const handle = await launchApp();
      const panel = await findPanelPage(handle.app);
      const calls = await countCalls(handle, method);

      await panel.getByRole("button", { name: button, exact: true }).click();

      await expect.poll(calls).toBe(1);
      await closeApp(handle);
    });
  }

  test("closing the window quits and the next start restores its tabs", async () => {
    const first = await launchApp();
    const panel = await findPanelPage(first.app);
    await openTab(first.app, "https://www.figma.com/design/AAA111aaa/alpha");
    await openTab(first.app, "https://www.figma.com/design/BBB222bbb/beta");
    await expect.poll(async () => (await stripTabs(panel)).length).toBe(2);

    const exited = first.app.waitForEvent("close");
    await panel.getByRole("button", { name: "Close window" }).click();
    await exited; // the last window closing ends the app (tray is off by default)

    const second = await launchApp({ userDataDir: first.userDataDir });
    const panel2 = await findPanelPage(second.app);
    await expect.poll(async () => (await stripTabs(panel2)).length).toBe(2);
    // Restored as the same files, not as two blank tabs.
    await expect
      .poll(() =>
        second.app.evaluate(({ webContents }) =>
          webContents
            .getAllWebContents()
            .map((wc) => wc.getURL().match(/design\/(\w+)/)?.[1])
            .filter(Boolean)
            .sort(),
        ),
      )
      .toEqual(["AAA111aaa", "BBB222bbb"]);

    await closeApp(second);
  });

  test("closing a window via the WM tears down its views and leaves the other window's IPC healthy (#103)", async () => {
    const handle = await launchApp();
    await openTab(handle.app, "https://www.figma.com/design/AAA111aaa/alpha");

    // Capture window 1's id and every WebContents it owns (panel + child views).
    const win1 = await handle.app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      const childIds = (w.contentView.children as Electron.WebContentsView[]).map(
        (v) => v.webContents.id,
      );
      return { id: w.id, wcIds: [w.webContents.id, ...childIds] };
    });

    // Open a second window and open a file tab inside it.
    await handle.app.evaluate(({ app }) => {
      app.emit("newWindow");
    });
    await expect
      .poll(() => handle.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
      .toBe(2);

    await openTab(handle.app, "https://www.figma.com/design/BBB222bbb/beta");
    await expect
      .poll(() =>
        handle.app.evaluate(({ webContents }) =>
          webContents.getAllWebContents().some((wc) => wc.getURL().includes("BBB222bbb")),
        ),
      )
      .toBe(true);

    // Record any uncaughtException in main, then close window 1 the way a WM
    // (Hyprland killactive / Alt+F4) does — directly on BrowserWindow, bypassing
    // the panel's windowClose IPC.
    await handle.app.evaluate(({ BrowserWindow }, id) => {
      (globalThis as any).__uncaught = [] as string[];
      process.on("uncaughtException", (err) => {
        (globalThis as any).__uncaught.push(String(err));
      });
      const target = BrowserWindow.getAllWindows().find((w) => w.id === id);
      target?.close();
    }, win1.id);

    // Window 1 is gone AND every WebContentsView it owned has been destroyed.
    await expect
      .poll(() => handle.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
      .toBe(1);
    await expect
      .poll(() =>
        handle.app.evaluate(({ webContents }, leakedIds) => {
          const alive = new Set(webContents.getAllWebContents().map((wc) => wc.id));
          return leakedIds.filter((id) => alive.has(id));
        }, win1.wcIds),
      )
      .toEqual([]);

    // Dispatch high-frequency IPCs from window 2's tab; with the stale window
    // removed, none of them throw "Object has been destroyed".
    await handle.app.evaluate(({ ipcMain, webContents }) => {
      const tabWc = webContents.getAllWebContents().find((wc) => wc.getURL().includes("BBB222bbb"));
      if (!tabWc) throw new Error("window 2 tab webContents not found");
      for (let i = 0; i < 5; i++) {
        ipcMain.emit("updateFullscreenMenuState", { sender: tabWc } as any, {
          actionCheckedState: { zoom: i % 2 === 0 },
        });
      }
      ipcMain.emit("setTabPreviewData", { sender: tabWc } as any, {
        thumbnailUrl: "https://example.com/thumb.png",
      });
    });

    const uncaught = await handle.app.evaluate(() => (globalThis as any).__uncaught as string[]);
    expect(uncaught).toEqual([]);

    await closeApp(handle);
  });

  test("closing the last window via the WM saves tabs and restores them on restart (#103)", async () => {
    const first = await launchApp();
    const panel = await findPanelPage(first.app);
    await openTab(first.app, "https://www.figma.com/design/AAA111aaa/alpha");
    await openTab(first.app, "https://www.figma.com/design/BBB222bbb/beta");
    await expect.poll(async () => (await stripTabs(panel)).length).toBe(2);

    const exited = first.app.waitForEvent("close");
    // Simulate WM close (Alt+F4 / Hyprland killactive) directly on BrowserWindow
    await first.app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.close();
    });
    await exited;

    const second = await launchApp({ userDataDir: first.userDataDir });
    const panel2 = await findPanelPage(second.app);
    await expect.poll(async () => (await stripTabs(panel2)).length).toBe(2);
    await expect
      .poll(() =>
        second.app.evaluate(({ webContents }) =>
          webContents
            .getAllWebContents()
            .map((wc) => wc.getURL().match(/design\/(\w+)/)?.[1])
            .filter(Boolean)
            .sort(),
        ),
      )
      .toEqual(["AAA111aaa", "BBB222bbb"]);

    await closeApp(second);
  });
});

test.describe("Main menu", () => {
  test("drops from the … button, right-aligned under it", async () => {
    const handle = await launchApp({
      settings: { app: { frameStyle: "gnome", frameStyleAuto: false } },
    });
    const panel = await findPanelPage(handle.app);

    // A native menu can't be inspected under xvfb; record where it was asked to pop.
    await handle.app.evaluate(({ Menu }) => {
      (globalThis as any).__popups = [];
      Menu.prototype.popup = (opts: any) => {
        (globalThis as any).__popups.push({ x: opts?.x, y: opts?.y });
      };
    });

    const button = panel.getByRole("button", { name: "Main menu" });
    await button.click();
    const box = (await button.boundingBox())!;

    await expect
      .poll(() => handle.app.evaluate(() => (globalThis as any).__popups))
      .toEqual([
        {
          x: Math.round(box.x + box.width) - MENU_WIDTH,
          y: Math.round(box.y + box.height),
        },
      ]);

    await closeApp(handle);
  });
});
