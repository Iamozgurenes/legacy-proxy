// A large folder must not answer a small count drift with SEARCH ALL. That
// command returns every UID, and on a Gmail-sized folder it stalls the proxy.

import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { Store } from "../../src/state/store.js";
import {
  BACKLOG_PER_SCAN,
  LARGE_MAILBOX_MESSAGES,
  buildThreadIndex,
  incrementalScan,
  shouldReconcileUidsBySearch,
} from "../../src/jmap/methods/threads.js";

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "thread-large-"));
  store = new Store(dir);
});

afterEach(() => {
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

it("repairs an empty folder without searching, and skips the search on a large one", () => {
  expect(shouldReconcileUidsBySearch(0, 4)).toBe(true);
  expect(shouldReconcileUidsBySearch(12, 12)).toBe(false);
  expect(shouldReconcileUidsBySearch(LARGE_MAILBOX_MESSAGES + 1, 10)).toBe(false);
  expect(incrementalScan(90, 1, 5_000, true).ranges).toEqual([{ start: 1, end: null }]);
  expect(incrementalScan(LARGE_MAILBOX_MESSAGES + 1, 79_900, 80_000, true).ranges).toEqual([{ start: 79_900, end: null }]);
  expect(incrementalScan(LARGE_MAILBOX_MESSAGES + 1, 1, 80_000, true)).toEqual({
    ranges: [
      { start: 1, end: BACKLOG_PER_SCAN },
      { start: 79_500, end: null },
    ],
    uidnext: BACKLOG_PER_SCAN + 1,
  });
  expect(incrementalScan(LARGE_MAILBOX_MESSAGES + 1, 1, 80_000, false).uidnext).toBe(80_000);
});

it("catches up a 30,000-message inbox that is 6,700 UIDs behind in two scans, not fourteen", () => {
  const first = incrementalScan(30_208, 28_138, 34_838, true);
  expect(first).toEqual({
    ranges: [
      { start: 28_138, end: 33_137 },
      { start: 34_338, end: null },
    ],
    uidnext: 33_138,
  });
  // The second scan sees 1,700 UIDs left: under the cap, it reads the rest in one go.
  const second = incrementalScan(30_208, first.uidnext, 34_838, true);
  expect(second).toEqual({ ranges: [{ start: 33_138, end: null }], uidnext: 34_838 });
});

it("does not SEARCH ALL when a large folder's cached count disagrees", async () => {
  const searches: unknown[] = [];
  const client = {
    mailbox: null as unknown,
    list: async () => [
      {
        path: "[Gmail]/All Mail",
        name: "All Mail",
        delimiter: "/",
        subscribed: true,
        specialUse: "\\All",
        status: { messages: 25_000, unseen: 0, uidNext: 25_001, uidValidity: 1n },
      },
    ],
    getMailboxLock: async (p: string) => {
      client.mailbox = { path: p, exists: 25_000, uidNext: 25_001, uidValidity: 1n };
      return { release: () => {} };
    },
    fetch: async function* () {},
    search: async (query: unknown) => {
      searches.push(query);
      return [];
    },
  };
  const account = store.upsertAccount({
    slug: "g",
    kind: "gmail",
    host: "imap.example",
    username: "u",
    vault: Buffer.from("v"),
  });
  await buildThreadIndex({ account, client: client as unknown as ImapFlow, store });
  expect(searches).toEqual([]);
});

it("fetches the backlog and the newest slice, and saves the backlog watermark", async () => {
  const fetches: string[] = [];
  const searches: unknown[] = [];
  const client = {
    mailbox: null as unknown,
    list: async () => [
      {
        path: "[Gmail]/All Mail",
        name: "All Mail",
        delimiter: "/",
        subscribed: true,
        specialUse: "\\All",
        status: { messages: 20_001, unseen: 0, uidNext: 80_000, uidValidity: 1n },
      },
    ],
    getMailboxLock: async (p: string) => {
      client.mailbox = { path: p, exists: 20_001, uidNext: 80_000, uidValidity: 1n };
      return { release: () => {} };
    },
    fetch: async function* (range: string) {
      fetches.push(range);
      const backlog = `1:${BACKLOG_PER_SCAN}`;
      if (range !== backlog && range !== "79500:*") return;
      const kept = range === backlog ? 100 : 79_500;
      const dropped = range === backlog ? BACKLOG_PER_SCAN + 1 : 79_499;
      yield { uid: kept, envelope: { messageId: `<${kept}@example>` }, internalDate: "2026-01-01T00:00:00Z" };
      yield { uid: dropped, envelope: { messageId: `<${dropped}@example>` }, internalDate: "2026-01-01T00:00:00Z" };
    },
    search: async (query: unknown) => {
      searches.push(query);
      return [];
    },
  };
  const account = store.upsertAccount({
    slug: "gap",
    kind: "gmail",
    host: "imap.example",
    username: "u",
    vault: Buffer.from("v"),
  });
  store.bumpState(account.id, "email");
  await buildThreadIndex({ account, client: client as unknown as ImapFlow, store });
  const mailbox = store.prep(`SELECT id FROM mailbox WHERE account_id = ?`).get(account.id) as { id: number };
  const scanned = store.getMailboxScan(account.id, mailbox.id);
  expect(scanned?.uidnext).toBe(80_000);
  store.putMailboxScan({ ...scanned!, uidnext: 1, scanned_at: Date.now() });
  fetches.length = 0;
  store.bumpState(account.id, "email");
  await buildThreadIndex({ account, client: client as unknown as ImapFlow, store });
  expect(fetches).toEqual([`1:${BACKLOG_PER_SCAN}`, "79500:*"]);
  expect(store.getEmailCacheUids(account.id, mailbox.id).sort((a, b) => a - b)).toEqual([100, 79_500]);
  expect(store.getMailboxScan(account.id, mailbox.id)?.uidnext).toBe(BACKLOG_PER_SCAN + 1);
  expect(searches).toEqual([]);
});
