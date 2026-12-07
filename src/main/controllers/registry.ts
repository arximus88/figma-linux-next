/**
 * IPC Registry — centralized registration of all main-process IPC handlers.
 *
 * Benefits:
 * - Single source of truth for channel → handler mapping
 * - Easy to audit which channels exist
 * - Prevents duplicate handler registration
 * - Type-safe handler signatures
 */
import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { isDev, isFigmaWebUrl, parseURL } from "Utils/Common";
import { logger } from "../Logger";

type IpcOnHandler = (event: IpcMainEvent, ...args: any[]) => void;
type IpcHandleHandler = (event: IpcMainInvokeEvent, ...args: any[]) => Promise<any> | any;

/**
 * Verify that an IPC message came from either a figma.com page or the app's
 * own local UI (file:// in production, localhost/127.0.0.1 in dev). External
 * origins that somehow land in a tab (e.g. SSO redirects) must never reach
 * privileged main-process IPC handlers.
 */
export function isTrustedIpcSender(event: IpcMainEvent | IpcMainInvokeEvent | undefined): boolean {
  const url = event?.senderFrame?.url || event?.sender?.getURL?.();
  if (!url) return true;
  if (isFigmaWebUrl(url)) return true;
  if (url.startsWith("file://")) return true;
  if (isDev) {
    const parsed = parseURL(url);
    if (parsed && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
      return true;
    }
  }
  return false;
}

interface RegisteredChannel {
  channel: string;
  type: "on" | "handle";
  source: string;
}

class IpcRegistry {
  private registered: RegisteredChannel[] = [];
  private sealed = false;

  /**
   * Register a fire-and-forget channel (ipcMain.on)
   */
  on(channel: string, handler: IpcOnHandler, source: string) {
    this.assertNotSealed(channel);
    this.assertNotDuplicate(channel);
    ipcMain.on(channel, (event, ...args) => {
      if (!isTrustedIpcSender(event)) {
        const senderUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || "<unknown>";
        logger.warn(`[IpcRegistry] blocked untrusted IPC "${channel}" from ${senderUrl}`);
        return;
      }
      handler(event as IpcMainEvent, ...args);
    });
    this.registered.push({ channel, type: "on", source });
  }

  /**
   * Register a request/response channel (ipcMain.handle)
   */
  handle(channel: string, handler: IpcHandleHandler, source: string) {
    this.assertNotSealed(channel);
    this.assertNotDuplicate(channel);
    ipcMain.handle(channel, (event, ...args) => {
      if (!isTrustedIpcSender(event)) {
        const senderUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || "<unknown>";
        logger.warn(`[IpcRegistry] blocked untrusted IPC handle "${channel}" from ${senderUrl}`);
        throw new Error(`Untrusted IPC sender for "${channel}"`);
      }
      return handler(event, ...args);
    });
    this.registered.push({ channel, type: "handle", source });
  }

  /**
   * Seal the registry — no more registrations allowed after this.
   * Call after all modules have registered their handlers.
   */
  seal() {
    this.sealed = true;
    logger.info(`[IpcRegistry] Sealed with ${this.registered.length} channels:`);
    for (const entry of this.registered) {
      logger.info(`  [${entry.type}] ${entry.channel} (${entry.source})`);
    }
  }

  /**
   * Get a summary of all registered channels (useful for debugging)
   */
  getSummary() {
    return this.registered.map((r) => `${r.type}:${r.channel} (${r.source})`);
  }

  private assertNotSealed(channel: string) {
    if (this.sealed) {
      throw new Error(`[IpcRegistry] Cannot register "${channel}" — registry is sealed`);
    }
  }

  private assertNotDuplicate(channel: string) {
    if (this.registered.some((r) => r.channel === channel)) {
      throw new Error(`[IpcRegistry] Duplicate registration for channel "${channel}"`);
    }
  }
}

export const ipcRegistry = new IpcRegistry();
