import {
  LaunchProps,
  LaunchType,
  Toast,
  environment,
  openExtensionPreferences,
  showHUD,
  showToast,
} from "@raycast/api";
import { AUTH_ERROR_MESSAGE, formatFlushedMessage } from "./core/capture";
import { PreferencesError, getExtensionConfig } from "./lib/client";

export default async function Command(props?: LaunchProps) {
  const isBackground = (props?.launchType ?? environment.launchType) === LaunchType.Background;

  let config;
  try {
    config = getExtensionConfig();
  } catch (err) {
    if (!isBackground) {
      const message = err instanceof PreferencesError ? err.message : "Check server URL and token in preferences";
      await showToast({
        style: Toast.Style.Failure,
        title: "Invalid extension preferences",
        message,
        primaryAction: {
          title: "Open Preferences",
          onAction: () => {
            void openExtensionPreferences();
          },
        },
      });
    }
    return;
  }

  const queued = await config.client.countQueue();
  if (queued === 0) {
    if (!isBackground) {
      await showHUD("No notes waiting to sync");
    }
    return;
  }

  const result = await config.client.flushQueue(config.token);

  if (result.status === "empty") {
    if (!isBackground) {
      await showHUD("No notes waiting to sync");
    }
    return;
  }

  if (result.status === "sent") {
    await showHUD(formatFlushedMessage(result.sent));
    return;
  }

  if (result.status === "locked") {
    if (!isBackground) {
      await showHUD("Already syncing waiting notes");
    }
    return;
  }

  if (result.status === "offline") {
    if (result.sent > 0) {
      await showHUD(`${formatFlushedMessage(result.sent)}, ${result.remaining} still waiting`);
    } else if (!isBackground) {
      await showHUD("Server unreachable — notes kept in queue");
    }
    return;
  }

  if (result.status === "auth_error") {
    if (!isBackground) {
      await showToast({
        style: Toast.Style.Failure,
        title: AUTH_ERROR_MESSAGE,
        message: "Waiting notes kept in queue. Check your token in extension preferences.",
        primaryAction: {
          title: "Open Preferences",
          onAction: () => {
            void openExtensionPreferences();
          },
        },
      });
    } else if (result.sent > 0) {
      await showHUD(`${formatFlushedMessage(result.sent)}, then token was rejected`);
    }
    return;
  }

  if (!isBackground) {
    await showToast({
      style: Toast.Style.Failure,
      title: "Could not sync waiting notes",
      message: result.serverError ?? `HTTP ${result.httpStatus}`,
    });
  }
}
