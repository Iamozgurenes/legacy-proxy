import { describe, it, expect } from "vitest";
import type { ImapFlow } from "imapflow";
import { sortUidsByReceived } from "../../src/jmap/methods/email.js";

// A folder that was restored: December mail sits at low UIDs, July mail at the top.
const DATES: Record<number, string> = {
  16772: "2026-12-01T07:02:17Z",
  21000: "2026-12-01T10:43:54Z",
  27434: "2026-12-01T12:59:43Z",
  27433: "2026-12-02T07:20:32Z",
  37408: "2026-07-27T07:12:39Z",
  37409: "2026-07-27T10:10:39Z",
};

function fakeClient() {
  const asked: number[][] = [];
  const client = {
    async *fetch(set: string) {
      const uids = set.split(",").flatMap((part) => {
        const [a, b] = part.split(":").map(Number);
        return b === undefined ? [a!] : Array.from({ length: b - a! + 1 }, (_, i) => a! + i);
      });
      asked.push(uids);
      for (const uid of uids) {
        if (DATES[uid]) yield { uid, internalDate: new Date(DATES[uid]!) };
      }
    },
  } as unknown as ImapFlow;
  return { client, asked };
}

describe("sortUidsByReceived", () => {
  it("orders by received date, not by UID", async () => {
    const { client } = fakeClient();
    const uids = [16772, 21000, 27433, 27434, 37408, 37409];
    const sorted = await sortUidsByReceived(client, "t:1:1", uids);
    // oldest first: July (high UIDs), then December
    expect(sorted).toEqual([37408, 37409, 16772, 21000, 27434, 27433]);
    // newest first is the reverse: the top of the list is the 2 December mail
    expect(sorted.slice().reverse()[0]).toBe(27433);
  });

  it("asks the server only for UIDs it has not seen", async () => {
    const { client, asked } = fakeClient();
    await sortUidsByReceived(client, "t:2:1", [16772, 37409]);
    await sortUidsByReceived(client, "t:2:1", [16772, 21000, 37409]);
    const second = asked.slice(1).flat();
    expect(second).toEqual([21000]);
  });
});
