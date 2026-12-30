import { LocalStorage, getPreferenceValues } from "@raycast/api";
import {
  InvalidServerUrlError,
  createCaptureClient,
  normalizeServerUrl,
  type CaptureClient,
  type FetchLike,
  type KeyValueStorage,
} from "../core/capture";

const LAST_FOLDER_PREFIX = "hostnotes:last-folder:";

export class PreferencesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreferencesError";
  }
}

export interface ExtensionConfig {
  serverUrl: string;
  token: string;
  client: CaptureClient;
}

const raycastStorage: KeyValueStorage = {
  async getItem(key: string) {
    const value = await LocalStorage.getItem<string>(key);
    return typeof value === "string" ? value : undefined;
  },
  async setItem(key: string, value: string) {
    await LocalStorage.setItem(key, value);
  },
  async removeItem(key: string) {
    await LocalStorage.removeItem(key);
  },
  async allItems() {
    return LocalStorage.allItems();
  },
};

const runtimeFetch: FetchLike = (input, init) => fetch(input, init);

// Cache per normalized serverUrl so concurrent commands in one runtime share the in-process lock,
// while preference changes take effect immediately.
const clientsByServer = new Map<string, CaptureClient>();

export function getCaptureClient(serverUrl: string): CaptureClient {
  const normalized = normalizeServerUrl(serverUrl);
  let client = clientsByServer.get(normalized);
  if (!client) {
    client = createCaptureClient({
      storage: raycastStorage,
      fetch: runtimeFetch,
      serverUrl: normalized,
    });
    clientsByServer.set(normalized, client);
  }
  return client;
}

export function getExtensionConfig(): ExtensionConfig {
  const prefs = getPreferenceValues<Preferences>();
  let serverUrl: string;
  try {
    serverUrl = normalizeServerUrl(prefs.serverUrl ?? "");
  } catch (err) {
    const message = err instanceof InvalidServerUrlError ? err.message : "Invalid server URL";
    throw new PreferencesError(message);
  }

  const token = (prefs.token ?? "").trim();
  if (!token) {
    throw new PreferencesError("Enter your API token in extension preferences");
  }

  return {
    serverUrl,
    token,
    client: getCaptureClient(serverUrl),
  };
}

export async function getLastFolder(serverUrl: string): Promise<string> {
  const key = `${LAST_FOLDER_PREFIX}${normalizeServerUrl(serverUrl)}`;
  const value = await LocalStorage.getItem<string>(key);
  return typeof value === "string" ? value : "";
}

export async function setLastFolder(serverUrl: string, folder: string): Promise<void> {
  const key = `${LAST_FOLDER_PREFIX}${normalizeServerUrl(serverUrl)}`;
  const trimmed = folder.trim();
  if (trimmed) {
    await LocalStorage.setItem(key, trimmed);
  } else {
    await LocalStorage.removeItem(key);
  }
}
