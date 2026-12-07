import { session } from "electron";

import * as Const from "Const";
import { isFigmaWebUrl } from "Utils/Common";
import { readAppVersion } from "Utils/Main";
import { dialogs } from "./Dialogs";
import { logger } from "./Logger";

const DEFAULT_ALLOWED_PERMISSIONS = new Set([
  "fullscreen",
  "pointerLock",
  "clipboard-read",
  "clipboard-write",
  "clipboard-sanitized-write",
]);

export default class Session {
  private _hasFigmaSession: boolean;
  private readonly grantedMicWebContents = new Set<number>();

  constructor() {
    this._hasFigmaSession = null;
  }

  public get hasFigmaSession() {
    return this._hasFigmaSession;
  }

  public handleAppReady = () => {
    session.defaultSession.setPermissionRequestHandler(
      (webContents, permission, callback, details) => {
        const originUrl = details?.requestingUrl || webContents?.getURL?.() || "";
        const isAllowedOrigin = isFigmaWebUrl(originUrl) || originUrl.startsWith("file://");
        if (!isAllowedOrigin) {
          logger.warn(
            `[session] denied permission "${permission}" for untrusted origin: ${originUrl || "<unknown>"}`,
          );
          return callback(false);
        }

        if (DEFAULT_ALLOWED_PERMISSIONS.has(permission)) {
          return callback(true);
        }

        if (permission === "media" && isFigmaWebUrl(originUrl)) {
          const wcId = webContents.id;
          if (this.grantedMicWebContents.has(wcId)) {
            return callback(true);
          }

          const id = dialogs.showMessageBoxSync({
            type: "question",
            title: "Figma",
            message: "Microphone access required for voice call.",
            detail: "Allow microphone access?",
            textOkButton: "Allow",
            textCancelButton: "Deny",
            defaultFocusedButton: "Ok",
          });

          if (id === 0) {
            this.grantedMicWebContents.add(wcId);
            webContents.once("destroyed", () => {
              this.grantedMicWebContents.delete(wcId);
            });
            return callback(true);
          }
        }

        return callback(false);
      },
    );

    const defaultUserAgent = session.defaultSession.getUserAgent();
    // Append "Figma/<version>" tag — Figma server inspects UA for this token
    // to differentiate the official desktop client from a generic browser.
    // Without it, server-side flows like add-account silently degrade to
    // single-session mode (no multi-user session_keys). The previous regex
    // (figma-linux 0.x) only fired when UA already contained "Figma/" (Mac
    // desktop case) — useless on Linux where UA has "figma-linux-next/0.0".
    const version = readAppVersion();
    const userAgent = defaultUserAgent.includes(" Figma/")
      ? defaultUserAgent
      : `${defaultUserAgent} Figma/${version}`;
    logger.info(`[session] UA set to: ${userAgent}`);

    session.defaultSession.setUserAgent(userAgent);
    session.defaultSession.cookies
      .get({
        url: Const.HOMEPAGE,
      })
      .then((cookies) => {
        this._hasFigmaSession = !!cookies.find((cookie) => {
          return cookie.name === Const.FIGMA_AUTH_COOKIE_NAME;
        });

        // On disk only: whether the server accepts it shows when the home tab
        // lands on /files/recents or /login (MainTab.sessionState).
        logger.info("[session] figma.com auth cookie on disk:", this._hasFigmaSession);
      })
      .catch((error: Error) =>
        logger.warn("[wm] failed to get cookies during handleAppReady:", Const.HOMEPAGE, error),
      );
    session.defaultSession.on("will-download", (_event, item, _webContents) => {
      const fileName = item.getFilename();
      const url = item.getURL();

      logger.info(`[Download] Starting download: ${fileName} from ${url}`);

      item.on("updated", (_event, state) => {
        if (state === "interrupted") {
          logger.warn(`[Download] Interrupted: ${fileName}`);
        } else if (state === "progressing") {
          if (item.isPaused()) {
            logger.info(`[Download] Paused: ${fileName}`);
          } else {
            // logger.info(`[Download] Progress: ${item.getReceivedBytes()} / ${item.getTotalBytes()}`);
          }
        }
      });
      item.once("done", (_event, state) => {
        if (state === "completed") {
          logger.info(`[Download] Completed: ${fileName}`);
        } else {
          logger.warn(`[Download] Failed: ${fileName} state: ${state}`);
        }
      });
    });
  };
}
