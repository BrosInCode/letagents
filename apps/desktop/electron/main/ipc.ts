import { registerDaemonMaintenanceIpcHandlers } from "./ipc-handlers/maintenance.js";
import electron from "electron";
import type { IpcMain } from "electron";

import { registerDesktopAppIpcHandlers } from "./ipc-handlers/app.js";
import { registerDesktopAskIpcHandlers } from "./ipc-handlers/asks.js";
import { registerConversationIpcHandlers } from "./ipc-handlers/conversations.js";
import { registerTicketConnectorIpcHandlers } from "./ipc-handlers/connectors.js";
import { registerDesktopAuthAndSetupIpcHandlers } from "./ipc-handlers/auth-setup.js";
import { registerDesktopPageIpcHandlers } from "./ipc-handlers/pages.js";
import { registerDesktopRentalDomainIpcHandlers } from "./ipc-handlers/rental.js";
import { registerDesktopRepoIpcHandlers } from "./ipc-handlers/repos.js";
import { registerDesktopRoomIpcHandlers } from "./ipc-handlers/rooms.js";
import { registerDesktopSupervisorIpcHandlers } from "./ipc-handlers/supervisor.js";
import { registerDesktopWorkerIpcHandlers } from "./ipc-handlers/workers.js";
import { reportDesktopIpcFailures } from "./ipc-errors.js";
import { refuseWebviewSenders } from "./ipc-sender-guard.js";

const { ipcMain } = electron as typeof import("electron");

/**
 * Compose the desktop IPC surface from bounded domain registrars.
 *
 * Handler implementations live with their domain dependencies so this module
 * remains an inventory of native capabilities rather than another application
 * layer.
 */
export function registerDesktopIpcHandlers(
  targetIpcMain: IpcMain = ipcMain,
): () => void {
  // Room pages and demos are webviews in the app window: none of them reaches
  // an app channel, whatever a registrar forgets to check.
  targetIpcMain = refuseWebviewSenders(targetIpcMain);
  // Every failure reaches the window as one error shape: a clean message, a
  // kind and the HTTP status, not Electron's "Error invoking remote method".
  targetIpcMain = reportDesktopIpcFailures(targetIpcMain);
  registerDesktopAuthAndSetupIpcHandlers(targetIpcMain);
  registerConversationIpcHandlers(targetIpcMain);
  registerDesktopAppIpcHandlers(targetIpcMain);
  registerDaemonMaintenanceIpcHandlers(targetIpcMain);
  registerDesktopRoomIpcHandlers(targetIpcMain);
  registerDesktopAskIpcHandlers(targetIpcMain);
  const startRentalServices = registerDesktopRentalDomainIpcHandlers(targetIpcMain);
  registerDesktopRepoIpcHandlers(targetIpcMain);
  registerDesktopSupervisorIpcHandlers(targetIpcMain);
  registerDesktopWorkerIpcHandlers(targetIpcMain);
  registerTicketConnectorIpcHandlers(targetIpcMain);
  registerDesktopPageIpcHandlers(targetIpcMain);
  return startRentalServices;
}
