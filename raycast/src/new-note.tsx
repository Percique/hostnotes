import {
  Action,
  ActionPanel,
  Form,
  Icon,
  LaunchProps,
  PopToRootType,
  Toast,
  getSelectedText,
  openExtensionPreferences,
  showHUD,
  showToast,
} from "@raycast/api";
import { useEffect, useRef, useState } from "react";
import { AUTH_ERROR_MESSAGE, OFFLINE_MESSAGE, formatFlushedMessage, validateNoteText } from "./core/capture";
import { PreferencesError, getExtensionConfig, getLastFolder, setLastFolder } from "./lib/client";

interface NewNoteFormValues {
  text: string;
  folder: string;
}

export default function Command(props: LaunchProps<{ draftValues: NewNoteFormValues }>) {
  const [text, setText] = useState(props.draftValues?.text ?? "");
  const [folder, setFolder] = useState(props.draftValues?.folder ?? "");
  const [textError, setTextError] = useState<string | undefined>();
  const [selectedText, setSelectedText] = useState<string | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [isLoading, setIsLoading] = useState(false);

  const textAreaRef = useRef<Form.TextArea>(null);
  const folderEditedRef = useRef(false);
  const submittingRef = useRef(false);
  const hasDraftFolder = props.draftValues?.folder !== undefined;

  useEffect(() => {
    let cancelled = false;

    getSelectedText()
      .then((selected) => {
        if (!cancelled && selected.trim().length > 0) {
          setSelectedText(selected);
        }
      })
      .catch(() => undefined);

    let config;
    try {
      config = getExtensionConfig();
    } catch {
      return () => {
        cancelled = true;
      };
    }

    if (!hasDraftFolder) {
      getLastFolder(config.serverUrl)
        .then((saved) => {
          if (!cancelled && !folderEditedRef.current && saved) {
            setFolder(saved);
          }
        })
        .catch(() => undefined);
    }

    // Flush any notes waiting for the current server when opening the form.
    (async () => {
      const queued = await config.client.countQueue();
      if (cancelled) return;
      setPendingCount(queued);
      if (queued === 0) return;

      const flushed = await config.client.flushQueue(config.token);
      if (cancelled) return;
      setPendingCount(flushed.remaining);

      if (flushed.sent > 0) {
        await showToast({ style: Toast.Style.Success, title: formatFlushedMessage(flushed.sent) });
      } else if (flushed.status === "auth_error") {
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
      }
    })().catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [hasDraftFolder]);

  function handleInsertSelectedText() {
    if (!selectedText) return;
    setText((prev) => (prev.trim().length > 0 ? `${prev.replace(/\s+$/, "")}\n\n${selectedText}` : selectedText));
    setTextError(undefined);
    textAreaRef.current?.focus();
  }

  async function handleSubmit(values: NewNoteFormValues): Promise<boolean> {
    if (submittingRef.current) return false;

    const validationError = validateNoteText(values.text);
    if (validationError) {
      setTextError(validationError);
      textAreaRef.current?.focus();
      return false;
    }

    submittingRef.current = true;
    setIsLoading(true);
    try {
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
        return false;
      }

      await setLastFolder(config.serverUrl, values.folder);

      const result = await config.client.capture({ text: values.text, folder: values.folder, token: config.token });
      setPendingCount(result.remaining);

      if (result.status === "sent") {
        await showHUD(result.message, { popToRootType: PopToRootType.Immediate });
        return true;
      }

      if (result.status === "queued") {
        await showHUD(OFFLINE_MESSAGE, { popToRootType: PopToRootType.Immediate });
        return true;
      }

      // The note is already safely queued — clear the field so pressing Save again won't duplicate it.
      setText("");
      if (result.status === "auth_error") {
        await showToast({
          style: Toast.Style.Failure,
          title: AUTH_ERROR_MESSAGE,
          message: "Note kept in queue. Check your token in extension preferences.",
          primaryAction: {
            title: "Open Preferences",
            onAction: () => {
              void openExtensionPreferences();
            },
          },
        });
        return true;
      }

      await showToast({
        style: Toast.Style.Failure,
        title: "Could not send note",
        message: `${result.message}. Note kept in queue.`,
      });
      return true;
    } finally {
      submittingRef.current = false;
      setIsLoading(false);
    }
  }

  return (
    <Form
      enableDrafts
      isLoading={isLoading}
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Save" icon={Icon.Check} onSubmit={handleSubmit} />
          {selectedText ? (
            <Action title="Insert Selected Text" icon={Icon.Clipboard} onAction={handleInsertSelectedText} />
          ) : null}
        </ActionPanel>
      }
    >
      <Form.TextArea
        id="text"
        title="Note"
        placeholder="Write your note in Markdown…"
        autoFocus
        enableMarkdown
        ref={textAreaRef}
        value={text}
        error={textError}
        onChange={(next) => {
          setText(next);
          if (textError) setTextError(undefined);
        }}
      />
      <Form.TextField
        id="folder"
        title="Folder"
        placeholder="Work/Projects (optional)"
        info='Last value is remembered. Use "/" for nested folders; new folders are created automatically.'
        value={folder}
        onChange={(next) => {
          folderEditedRef.current = true;
          setFolder(next);
        }}
      />
      {selectedText ? (
        <Form.Description
          title="Selection"
          text='Selected text is available from the frontmost app — use "Insert Selected Text" (⌘⇧↵).'
        />
      ) : null}
      {pendingCount > 0 ? (
        <Form.Description
          title="Waiting to sync"
          text={pendingCount === 1 ? "1 note waiting to sync" : `${pendingCount} notes waiting to sync`}
        />
      ) : null}
    </Form>
  );
}
