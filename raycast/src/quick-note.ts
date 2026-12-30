import { LaunchProps, Toast, openExtensionPreferences, showHUD, showToast } from "@raycast/api";
import { AUTH_ERROR_MESSAGE, OFFLINE_MESSAGE, validateNoteText } from "./core/capture";
import { PreferencesError, getExtensionConfig } from "./lib/client";

export default async function Command(props: LaunchProps<{ arguments: Arguments.QuickNote }>) {
  const text = props.arguments.text ?? "";
  const folder = props.arguments.folder ?? "";

  const validationError = validateNoteText(text);
  if (validationError) {
    await showToast({ style: Toast.Style.Failure, title: validationError });
    return;
  }

  let config;
  try {
    config = getExtensionConfig();
  } catch (err) {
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
    return;
  }

  const toast = await showToast({ style: Toast.Style.Animated, title: "Saving note…" });
  const result = await config.client.capture({ text, folder, token: config.token });

  if (result.status === "sent") {
    await toast.hide();
    await showHUD(result.message);
    return;
  }

  if (result.status === "queued") {
    await toast.hide();
    await showHUD(OFFLINE_MESSAGE);
    return;
  }

  if (result.status === "auth_error") {
    toast.style = Toast.Style.Failure;
    toast.title = AUTH_ERROR_MESSAGE;
    toast.message = "Note kept in queue. Check your token in extension preferences.";
    toast.primaryAction = {
      title: "Open Preferences",
      onAction: () => {
        void openExtensionPreferences();
      },
    };
    return;
  }

  toast.style = Toast.Style.Failure;
  toast.title = "Could not send note";
  toast.message = `${result.message}. Note kept in queue.`;
}
