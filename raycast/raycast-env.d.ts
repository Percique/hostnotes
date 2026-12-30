/// <reference types="@raycast/api">

/* 🚧 🚧 🚧
 * This file is auto-generated from the extension's manifest.
 * Do not modify manually. Instead, update the `package.json` file.
 * 🚧 🚧 🚧 */

/* eslint-disable @typescript-eslint/ban-types */

type ExtensionPreferences = {
  /** Server URL - URL of your Hostnotes server (HTTPS required for public hosts) */
  "serverUrl": string,
  /** API Token - Create with `npm run token -- create raycast capture` */
  "token": string
}

/** Preferences accessible in all the extension's commands */
declare type Preferences = ExtensionPreferences

declare namespace Preferences {
  /** Preferences accessible in the `quick-note` command */
  export type QuickNote = ExtensionPreferences & {}
  /** Preferences accessible in the `new-note` command */
  export type NewNote = ExtensionPreferences & {}
  /** Preferences accessible in the `flush-queue` command */
  export type FlushQueue = ExtensionPreferences & {}
}

declare namespace Arguments {
  /** Arguments passed to the `quick-note` command */
  export type QuickNote = {
  /** Note text */
  "text": string,
  /** Folder (optional) */
  "folder": string
}
  /** Arguments passed to the `new-note` command */
  export type NewNote = {}
  /** Arguments passed to the `flush-queue` command */
  export type FlushQueue = {}
}

