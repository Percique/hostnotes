import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AUTH_ERROR_MESSAGE,
  InvalidServerUrlError,
  MAX_FOLDER_DEPTH,
  MAX_TEXT_LENGTH,
  OFFLINE_MESSAGE,
  QUEUE_ITEM_PREFIX,
  createCaptureClient,
  formatFlushedMessage,
  getFlushLockKey,
  normalizeFolder,
  normalizeServerUrl,
  validateNoteText,
  type FetchLike,
  type FetchResponseLike,
  type KeyValueStorage,
} from "../src/core/capture.ts";

const TEST_SERVER = "https://notes.example.com";

function createMemoryStorage(): KeyValueStorage & { dump(): Map<string, string> } {
  const map = new Map<string, string>();
  return {
    async getItem(key: string) {
      return map.get(key);
    },
    async setItem(key: string, value: string) {
      map.set(key, value);
    },
    async removeItem(key: string) {
      map.delete(key);
    },
    async allItems() {
      return Object.fromEntries(map.entries());
    },
    dump() {
      return map;
    },
  };
}

function jsonResponse(status: number, body: unknown = { created: true }): FetchResponseLike {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return raw;
    },
  };
}

interface RecordedRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: { id: string; text: string; folder?: string };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("normalizeServerUrl", () => {
  it("normalizes HTTPS URLs, default ports, paths, and scheme-less hostnames", () => {
    assert.equal(normalizeServerUrl("https://notes.example.com"), "https://notes.example.com");
    assert.equal(normalizeServerUrl("  HTTPS://Notes.Example.COM:443///  "), "https://notes.example.com");
    assert.equal(normalizeServerUrl("https://notes.example.com."), "https://notes.example.com");
    assert.equal(normalizeServerUrl("https://notes.example.com:8443/"), "https://notes.example.com:8443");
    assert.equal(normalizeServerUrl("https://notes.example.com/api/capture/"), "https://notes.example.com");
    assert.equal(normalizeServerUrl("https://notes.example.com/notes/api/capture"), "https://notes.example.com/notes");
    assert.equal(normalizeServerUrl("https://notes.example.com/notes/"), "https://notes.example.com/notes");
    assert.equal(normalizeServerUrl("notes.example.com"), "https://notes.example.com");
    assert.equal(normalizeServerUrl("notes.example.com:8443/sub/"), "https://notes.example.com:8443/sub");
  });

  it("allows HTTP for localhost, private IPs, .local, .ts.net, and single-label names", () => {
    assert.equal(normalizeServerUrl("http://localhost:3000/"), "http://localhost:3000");
    assert.equal(normalizeServerUrl("http://localhost:80"), "http://localhost");
    assert.equal(normalizeServerUrl("http://notes.localhost:3000"), "http://notes.localhost:3000");
    assert.equal(normalizeServerUrl("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
    assert.equal(normalizeServerUrl("http://10.0.0.5:3000"), "http://10.0.0.5:3000");
    assert.equal(normalizeServerUrl("http://172.16.0.1:3000"), "http://172.16.0.1:3000");
    assert.equal(normalizeServerUrl("http://172.31.255.254"), "http://172.31.255.254");
    assert.equal(normalizeServerUrl("http://192.168.1.50:3000"), "http://192.168.1.50:3000");
    assert.equal(normalizeServerUrl("http://169.254.1.10:3000"), "http://169.254.1.10:3000");
    assert.equal(normalizeServerUrl("http://100.64.0.1:3000"), "http://100.64.0.1:3000");
    assert.equal(normalizeServerUrl("http://100.127.255.254"), "http://100.127.255.254");
    assert.equal(normalizeServerUrl("http://[::1]:3000"), "http://[::1]:3000");
    assert.equal(normalizeServerUrl("http://[fd7a:115c:a1e0::1]:3000"), "http://[fd7a:115c:a1e0::1]:3000");
    assert.equal(normalizeServerUrl("http://[fe80::1]:3000"), "http://[fe80::1]:3000");
    assert.equal(normalizeServerUrl("http://[::ffff:192.168.1.10]:3000"), "http://[::ffff:c0a8:10a]:3000");
    assert.equal(normalizeServerUrl("http://macmini.local:3000"), "http://macmini.local:3000");
    assert.equal(normalizeServerUrl("http://notes.tail1234.ts.net"), "http://notes.tail1234.ts.net");
    assert.equal(normalizeServerUrl("http://homeserver:3000"), "http://homeserver:3000");
    assert.equal(normalizeServerUrl("http://nas"), "http://nas");
  });

  it("rejects HTTP for public hosts and rejects invalid URLs", () => {
    const rejected = [
      "",
      "   ",
      "http://notes.example.com",
      "http://notes.example.com.",
      "http://localhost.example.com",
      "http://127.0.0.1.example.com",
      "http://ts.net",
      "http://evil-ts.net",
      "http://notes.local.example.com",
      "http://8.8.8.8:3000",
      "http://172.15.0.1",
      "http://172.32.0.1",
      "http://100.63.255.255",
      "http://100.128.0.1",
      "http://0.0.0.0:3000",
      "http://134744072",
      "http://[2001:db8::1]:3000",
      "http://[::ffff:8.8.8.8]",
      "http://.local",
      "http://.ts.net",
      "ftp://notes.example.com",
      "javascript:alert(1)",
      "https://user:pass@notes.example.com",
      "https://notes.example.com?foo=bar",
      "https://notes.example.com#section",
      "https://..example.com",
    ];
    for (const input of rejected) {
      assert.throws(() => normalizeServerUrl(input), InvalidServerUrlError, `Expected rejection for: ${input}`);
    }
  });
});

describe("normalizeFolder, validateNoteText & formatFlushedMessage", () => {
  it("normalizes folder paths to server rules including Unicode/Cyrillic names", () => {
    assert.equal(normalizeFolder(undefined), "");
    assert.equal(normalizeFolder("   "), "");
    assert.equal(normalizeFolder("Meetings"), "Meetings");
    assert.equal(normalizeFolder(" /Work / Projects/ "), "Work/Projects");
    assert.equal(normalizeFolder("../.hidden/a:b"), "hidden/a b");
    assert.equal(normalizeFolder("Работа / Идеи"), "Работа/Идеи");
    assert.equal(normalizeFolder(Array(12).fill("dir").join("/")).split("/").length, MAX_FOLDER_DEPTH);
  });

  it("validates note text bounds", () => {
    assert.ok(validateNoteText(""));
    assert.ok(validateNoteText("   \n\t "));
    assert.equal(validateNoteText("Hello"), null);
    assert.equal(validateNoteText("a".repeat(MAX_TEXT_LENGTH)), null);
    assert.ok(validateNoteText("a".repeat(MAX_TEXT_LENGTH + 1)));
  });

  it("formats singular and plural synced counts in English", () => {
    assert.equal(formatFlushedMessage(1), "Synced 1 waiting note");
    assert.equal(formatFlushedMessage(2), "Synced 2 waiting notes");
    assert.equal(formatFlushedMessage(11), "Synced 11 waiting notes");
  });
});

describe("createCaptureClient", () => {
  it("sends POST /api/capture with Bearer token, UUID id, and removes from storage only after 2xx", async () => {
    const storage = createMemoryStorage();
    const requests: RecordedRequest[] = [];
    let queueCountDuringRequest = -1;

    const fetchMock: FetchLike = async (url, init) => {
      queueCountDuringRequest = await client.countQueue();
      requests.push({
        url,
        method: init?.method,
        headers: init?.headers,
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      return jsonResponse(201, { note: { id: "x" }, created: true });
    };

    const client = createCaptureClient({ storage, fetch: fetchMock, serverUrl: `${TEST_SERVER}/` });
    const result = await client.capture({ text: "First note", folder: "Work / Ideas", token: "secret-tok" });

    assert.equal(result.status, "sent");
    assert.equal(result.message, "Note saved");
    assert.equal(result.remaining, 0);
    assert.equal(queueCountDuringRequest, 1, "item must remain in storage until 2xx is received");
    assert.equal(await client.countQueue(), 0);

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, `${TEST_SERVER}/api/capture`);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].headers?.Authorization, "Bearer secret-tok");
    assert.equal(requests[0].headers?.["Content-Type"], "application/json");
    assert.match(requests[0].body!.id, /^[\w-]{8,64}$/);
    assert.equal(requests[0].body!.text, "First note");
    assert.equal(requests[0].body!.folder, "Work/Ideas");
  });

  it("omits folder field when no folder is provided", async () => {
    const storage = createMemoryStorage();
    let capturedBody = "";

    const client = createCaptureClient({
      storage,
      serverUrl: TEST_SERVER,
      fetch: async (_url, init) => {
        capturedBody = init?.body ?? "";
        return jsonResponse(200);
      },
    });

    const result = await client.capture({ text: "No folder", folder: "  ", token: "tok" });
    assert.equal(result.status, "sent");
    const parsed = JSON.parse(capturedBody) as Record<string, unknown>;
    assert.equal("folder" in parsed, false);
  });

  it("queues note on network error, timeout, and 5xx, keeping original id for retries", async () => {
    const storage = createMemoryStorage();
    let mode: "network" | "timeout" | "503" = "network";
    let aborted = false;

    const fetchMock: FetchLike = async (_url, init) => {
      if (mode === "network") {
        throw new TypeError("fetch failed");
      }
      if (mode === "timeout") {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return jsonResponse(503, { error: "Service unavailable" });
    };

    let t = 1_000;
    const client = createCaptureClient({
      storage,
      serverUrl: TEST_SERVER,
      fetch: fetchMock,
      timeoutMs: 25,
      now: () => (t += 10),
    });

    const r1 = await client.capture({ text: "Network failure", token: "tok" });
    assert.equal(r1.status, "queued");
    assert.equal(r1.message, OFFLINE_MESSAGE);

    mode = "timeout";
    const r2 = await client.capture({ text: "Timed out", token: "tok" });
    assert.equal(aborted, true);
    assert.equal(r2.status, "queued");
    assert.equal(r2.message, OFFLINE_MESSAGE);

    mode = "503";
    const r3 = await client.capture({ text: "Server 503", token: "tok" });
    assert.equal(r3.status, "queued");
    assert.equal(r3.message, OFFLINE_MESSAGE);

    const queue = await client.getQueue();
    assert.equal(queue.length, 3);
    assert.deepEqual(
      queue.map((q) => q.text),
      ["Network failure", "Timed out", "Server 503"],
    );
    assert.equal(queue[0].id, r1.id);
    assert.equal(queue[1].id, r2.id);
    assert.equal(queue[2].id, r3.id);
    assert.ok(queue.every((q) => q.serverUrl === TEST_SERVER));
  });

  it("flushes queue strictly FIFO, stops on failure, and retries with identical id", async () => {
    const storage = createMemoryStorage();
    const sentPayloads: Array<{ id: string; text: string }> = [];
    let attempt = 0;
    let online = false;

    const fetchMock: FetchLike = async (_url, init) => {
      const body = JSON.parse(init?.body ?? "{}") as { id: string; text: string };
      if (!online) throw new Error("EHOSTUNREACH");
      attempt += 1;
      sentPayloads.push(body);
      // Fail the second item with 502 on its first attempt.
      if (attempt === 2) {
        return jsonResponse(502, { error: "Bad Gateway" });
      }
      return jsonResponse(200, { created: true });
    };

    let clock = 5_000;
    const client = createCaptureClient({ storage, serverUrl: TEST_SERVER, fetch: fetchMock, now: () => (clock += 5) });

    const q1 = await client.capture({ text: "First", token: "tok" });
    const q2 = await client.capture({ text: "Second", token: "tok" });
    const q3 = await client.capture({ text: "Third", token: "tok" });
    assert.equal(await client.countQueue(), 3);

    online = true;
    const firstFlush = await client.flushQueue("tok");
    assert.equal(firstFlush.status, "offline");
    assert.equal(firstFlush.sent, 1);
    assert.equal(firstFlush.remaining, 2);
    // Must not skip the failed second item and send the third out of order.
    assert.deepEqual(
      sentPayloads.map((p) => p.text),
      ["First", "Second"],
    );

    const remaining = await client.getQueue();
    assert.deepEqual(
      remaining.map((r) => ({ id: r.id, text: r.text })),
      [
        { id: q2.id, text: "Second" },
        { id: q3.id, text: "Third" },
      ],
    );

    // Capturing a fourth note flushes q2 and q3 first, then sends q4.
    const q4 = await client.capture({ text: "Fourth", token: "tok" });
    assert.equal(q4.status, "sent");
    assert.equal(q4.flushedPreviously, 2);
    assert.equal(q4.message, "Note saved (+2 from queue)");
    assert.equal(await client.countQueue(), 0);

    assert.deepEqual(sentPayloads, [
      { id: q1.id!, text: "First" },
      { id: q2.id!, text: "Second" },
      { id: q2.id!, text: "Second" },
      { id: q3.id!, text: "Third" },
      { id: q4.id!, text: "Fourth" },
    ]);
  });

  it("binds queued notes to their original server and never sends them to another server", async () => {
    const sharedStorage = createMemoryStorage();
    const sent: Array<{ url: string; id: string; text: string }> = [];
    let serverAOnline = false;

    const fetchMock: FetchLike = async (url, init) => {
      if (url.startsWith("https://home.example.com") && !serverAOnline) {
        throw new Error("EHOSTUNREACH");
      }
      const body = JSON.parse(init?.body ?? "{}") as { id: string; text: string };
      sent.push({ url, id: body.id, text: body.text });
      return jsonResponse(200);
    };

    const clientHome = createCaptureClient({
      storage: sharedStorage,
      fetch: fetchMock,
      serverUrl: "https://home.example.com",
    });

    const home1 = await clientHome.capture({ text: "Private home note 1", token: "tok-home" });
    const home2 = await clientHome.capture({ text: "Private home note 2", token: "tok-home" });
    assert.equal(home1.status, "queued");
    assert.equal(home2.status, "queued");
    assert.equal(await clientHome.countQueue(), 2);

    // Switch to another server using the exact same LocalStorage.
    const clientWork = createCaptureClient({
      storage: sharedStorage,
      fetch: fetchMock,
      serverUrl: "https://work.example.com",
    });

    assert.equal(await clientWork.countQueue(), 0);
    assert.deepEqual(await clientWork.getQueue(), []);
    assert.equal((await clientWork.flushQueue("tok-work")).status, "empty");
    assert.equal(sent.length, 0);

    const workNote = await clientWork.capture({ text: "Work note", token: "tok-work" });
    assert.equal(workNote.status, "sent");
    assert.equal(workNote.flushedPreviously, 0);
    assert.deepEqual(sent, [{ url: "https://work.example.com/api/capture", id: workNote.id!, text: "Work note" }]);

    // Switching back to an equivalent URL form for home flushes home's original notes.
    serverAOnline = true;
    const clientHomeVariant = createCaptureClient({
      storage: sharedStorage,
      fetch: fetchMock,
      serverUrl: "HTTPS://HOME.EXAMPLE.COM:443/api/capture/",
    });
    assert.equal(await clientHomeVariant.countQueue(), 2);

    const flushed = await clientHomeVariant.flushQueue("tok-home");
    assert.equal(flushed.status, "sent");
    assert.equal(flushed.sent, 2);
    assert.equal(await clientHomeVariant.countQueue(), 0);
    assert.deepEqual(sent, [
      { url: "https://work.example.com/api/capture", id: workNote.id!, text: "Work note" },
      { url: "https://home.example.com/api/capture", id: home1.id!, text: "Private home note 1" },
      { url: "https://home.example.com/api/capture", id: home2.id!, text: "Private home note 2" },
    ]);
  });

  it("never sends legacy or unbound queue entries that lack a valid serverUrl", async () => {
    const storage = createMemoryStorage();
    await storage.setItem(
      `${QUEUE_ITEM_PREFIX}000000000001000:000001:legacy-id`,
      JSON.stringify({ id: "legacy-id", text: "Unbound note", folder: "", createdAt: 1000, seq: 1 }),
    );

    let calls = 0;
    const client = createCaptureClient({
      storage,
      serverUrl: TEST_SERVER,
      fetch: async () => {
        calls += 1;
        return jsonResponse(200);
      },
    });

    assert.equal(await client.countQueue(), 0);
    const res = await client.flushQueue("tok");
    assert.equal(res.status, "empty");
    assert.equal(calls, 0);
  });

  it("keeps notes in queue on 401/403 and never leaks token", async () => {
    const storage = createMemoryStorage();
    const secret = "super-secret-bearer-token-123";
    let calls = 0;

    const client = createCaptureClient({
      storage,
      serverUrl: TEST_SERVER,
      fetch: async () => {
        calls += 1;
        return jsonResponse(calls === 1 ? 401 : 403, { error: `Bad token ${secret}` });
      },
    });

    const r1 = await client.capture({ text: "Important note", token: secret });
    assert.equal(r1.status, "auth_error");
    assert.equal(r1.httpStatus, 401);
    assert.equal(r1.message, AUTH_ERROR_MESSAGE);
    assert.equal(r1.serverError, undefined, "token must never leak into serverError");
    assert.equal(r1.message.includes(secret), false);
    assert.equal(await client.countQueue(), 1);

    const f2 = await client.flushQueue(secret);
    assert.equal(f2.status, "auth_error");
    assert.equal(f2.httpStatus, 403);
    assert.equal(f2.remaining, 1);
    assert.equal(calls, 2);
  });

  it("keeps item in queue on unexpected 400 and surfaces server error", async () => {
    const storage = createMemoryStorage();
    const client = createCaptureClient({
      storage,
      serverUrl: TEST_SERVER,
      fetch: async () => jsonResponse(400, { error: "Invalid payload" }),
    });

    const res = await client.capture({ text: "Test", token: "tok" });
    assert.equal(res.status, "client_error");
    assert.equal(res.httpStatus, 400);
    assert.equal(res.message, "Invalid payload");
    assert.equal(await client.countQueue(), 1);
  });

  it("guards against concurrent flushes within the same process", async () => {
    const storage = createMemoryStorage();
    const gate = createDeferred();
    let fetchCalls = 0;

    const client = createCaptureClient({
      storage,
      serverUrl: TEST_SERVER,
      fetch: async () => {
        fetchCalls += 1;
        await gate.promise;
        return jsonResponse(200);
      },
    });

    await client.enqueue("Queued item", "");
    const p1 = client.flushQueue("tok");
    const p2 = client.flushQueue("tok");

    assert.equal((await p2).status, "locked");
    gate.resolve();
    const r1 = await p1;
    assert.equal(r1.status, "sent");
    assert.equal(r1.sent, 1);
    assert.equal(fetchCalls, 1);
  });

  it("guards against concurrent flushes across separate command processes and never loses concurrently enqueued items", async () => {
    const sharedStorage = createMemoryStorage();
    const firstItemGate = createDeferred();
    const sentTexts: string[] = [];

    const fetchA: FetchLike = async (_url, init) => {
      const body = JSON.parse(init?.body ?? "{}") as { text: string };
      sentTexts.push(`A:${body.text}`);
      if (body.text === "From queue") {
        await firstItemGate.promise;
      }
      return jsonResponse(200);
    };

    const fetchB: FetchLike = async (_url, init) => {
      const body = JSON.parse(init?.body ?? "{}") as { text: string };
      sentTexts.push(`B:${body.text}`);
      return jsonResponse(200);
    };

    let clock = 10_000;
    const clientA = createCaptureClient({
      storage: sharedStorage,
      serverUrl: TEST_SERVER,
      fetch: fetchA,
      now: () => (clock += 1),
    });
    const clientB = createCaptureClient({
      storage: sharedStorage,
      serverUrl: TEST_SERVER,
      fetch: fetchB,
      now: () => (clock += 1),
    });

    await clientA.enqueue("From queue", "");

    // Process A starts flushing and holds the LocalStorage lock.
    const flushA = clientA.flushQueue("tok");
    await new Promise((r) => setTimeout(r, 10));

    // Process B attempts to flush the same server — gets locked without calling fetch.
    const flushB = await clientB.flushQueue("tok");
    assert.equal(flushB.status, "locked");

    // Process B enqueues a new note while Process A is mid-flight.
    const captureB = await clientB.capture({ text: "Added concurrently", token: "tok" });
    assert.equal(captureB.status, "queued");
    assert.equal(captureB.message, OFFLINE_MESSAGE);

    // Process A finishes the first note and picks up the new one before releasing the lock.
    firstItemGate.resolve();
    const resultA = await flushA;
    assert.equal(resultA.status, "sent");
    assert.equal(resultA.sent, 2);
    assert.equal(await clientA.countQueue(), 0);
    assert.deepEqual(sentTexts, ["A:From queue", "A:Added concurrently"]);
  });

  it("reclaims an expired flush lock after a crashed process", async () => {
    const storage = createMemoryStorage();
    const clock = 100_000;
    const lockKey = getFlushLockKey(TEST_SERVER);

    await storage.setItem(lockKey, JSON.stringify({ owner: "crashed-proc", expiresAt: clock - 1 }));
    const client = createCaptureClient({
      storage,
      serverUrl: TEST_SERVER,
      fetch: async () => jsonResponse(200),
      now: () => clock,
    });

    await client.enqueue("After crash", "");
    const result = await client.flushQueue("tok");
    assert.equal(result.status, "sent");
    assert.equal(result.sent, 1);
    assert.equal(await storage.getItem(lockKey), undefined);
  });

  it("coordinates in-process capture with an already running mount flush", async () => {
    const storage = createMemoryStorage();
    const gate = createDeferred();
    const sentTexts: string[] = [];

    const client = createCaptureClient({
      storage,
      serverUrl: TEST_SERVER,
      fetch: async (_url, init) => {
        const body = JSON.parse(init?.body ?? "{}") as { text: string };
        sentTexts.push(body.text);
        if (body.text === "Older") {
          await gate.promise;
        }
        return jsonResponse(200);
      },
    });

    await client.enqueue("Older", "");
    const mountFlush = client.flushQueue("tok");
    await new Promise((r) => setTimeout(r, 10));

    const userCapture = client.capture({ text: "Just typed", token: "tok" });
    gate.resolve();

    const [flushRes, capRes] = await Promise.all([mountFlush, userCapture]);
    assert.equal(flushRes.status, "sent");
    assert.equal(capRes.status, "sent");
    assert.equal(capRes.flushedPreviously, 1);
    assert.deepEqual(sentTexts, ["Older", "Just typed"]);
    assert.equal(await client.countQueue(), 0);
  });

  it("returns empty without calling fetch when queue has no items", async () => {
    const storage = createMemoryStorage();
    let calls = 0;
    const client = createCaptureClient({
      storage,
      serverUrl: TEST_SERVER,
      fetch: async () => {
        calls += 1;
        return jsonResponse(200);
      },
    });

    const res = await client.flushQueue("tok");
    assert.equal(res.status, "empty");
    assert.equal(res.sent, 0);
    assert.equal(res.remaining, 0);
    assert.equal(calls, 0);
  });

  it("returns queued immediately when in-process mount flush fails offline", async () => {
    const storage = createMemoryStorage();
    const gate = createDeferred();
    let calls = 0;

    const client = createCaptureClient({
      storage,
      serverUrl: TEST_SERVER,
      fetch: async () => {
        calls += 1;
        await gate.promise;
        throw new Error("ECONNREFUSED");
      },
    });

    await client.enqueue("Older", "");
    const mountFlush = client.flushQueue("tok");
    await new Promise((r) => setTimeout(r, 10));

    const userCapture = client.capture({ text: "New offline note", token: "tok" });
    gate.resolve();

    const [flushRes, capRes] = await Promise.all([mountFlush, userCapture]);
    assert.equal(flushRes.status, "offline");
    assert.equal(capRes.status, "queued");
    assert.equal(capRes.message, OFFLINE_MESSAGE);
    assert.equal(calls, 1, "must not start a second network request right after a network failure");
    assert.equal(await client.countQueue(), 2);
  });

  it("ignores corrupted storage entries and retries 429/408 as offline", async () => {
    const storage = createMemoryStorage();
    await storage.setItem(`${QUEUE_ITEM_PREFIX}broken`, "{not-json");
    await storage.setItem(`hostnotes:last-folder:${TEST_SERVER}`, "Work");

    let status = 429;
    const client = createCaptureClient({
      storage,
      serverUrl: TEST_SERVER,
      fetch: async () => jsonResponse(status),
    });

    const r1 = await client.capture({ text: "Rate limited", token: "tok" });
    assert.equal(r1.status, "queued");
    assert.equal(await client.countQueue(), 1);

    status = 408;
    const f2 = await client.flushQueue("tok");
    assert.equal(f2.status, "offline");
    assert.equal(f2.remaining, 1);

    status = 200;
    const f3 = await client.flushQueue("tok");
    assert.equal(f3.status, "sent");
    assert.equal(f3.sent, 1);
    assert.equal(await client.countQueue(), 0);
  });
});
