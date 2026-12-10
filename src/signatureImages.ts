import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Fork addition: pictures for a mail signature (a logo), uploaded by a signed-in
 * user and served to anyone at a stable https address, so the recipient's mail
 * client can load them. A signature can't carry the picture itself: the
 * server limits how long a stored signature may be, and Gmail and Outlook
 * don't show data: images.
 *
 * Files are named after their content (sha256), so uploading the same picture
 * again gives the same address and a name can't be guessed from a neighbour's.
 * The type is read from the file's own first bytes, never from what the
 * client says it is. SVG is refused: it can carry script, and mail clients
 * don't render it anyway.
 */

// The same cap as the admin's branding uploads. A logo is tens of KB; the room
// is for a photo or a banner.
export const SIGNATURE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const SIGNATURE_IMAGES_PER_ACCOUNT = 20;

const NAME_RE = /^[0-9a-f]{32}\.(?:png|jpg|gif|webp)$/;

export interface SignatureImageType {
  ext: "png" | "jpg" | "gif" | "webp";
  mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
}

const TYPES: Record<SignatureImageType["ext"], SignatureImageType> = {
  png: { ext: "png", mime: "image/png" },
  jpg: { ext: "jpg", mime: "image/jpeg" },
  gif: { ext: "gif", mime: "image/gif" },
  webp: { ext: "webp", mime: "image/webp" },
};

/** The picture type `body` really is, from its magic bytes, or null. */
export function detectImageType(body: Buffer): SignatureImageType | null {
  if (body.length >= 8 && body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return TYPES.png;
  }
  if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return TYPES.jpg;
  if (body.length >= 6) {
    const head = body.subarray(0, 6).toString("latin1");
    if (head === "GIF87a" || head === "GIF89a") return TYPES.gif;
  }
  if (
    body.length >= 12 &&
    body.subarray(0, 4).toString("latin1") === "RIFF" &&
    body.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return TYPES.webp;
  }
  return null;
}

export type SaveResult =
  | { ok: true; name: string; type: SignatureImageType; size: number }
  | { ok: false; reason: "empty" | "tooLarge" | "type" | "quota" };

interface Index {
  /** name -> ids of the accounts that uploaded it */
  owners: Record<string, number[]>;
}

export class SignatureImages {
  private readonly dir: string;
  private readonly indexPath: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, "signature-images");
    this.indexPath = path.join(this.dir, "index.json");
    fs.mkdirSync(this.dir, { recursive: true });
  }

  private readIndex(): Index {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, "utf8")) as Partial<Index>;
      return { owners: parsed.owners && typeof parsed.owners === "object" ? parsed.owners : {} };
    } catch {
      return { owners: {} };
    }
  }

  private writeIndex(index: Index): void {
    const tmp = `${this.indexPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(index), { mode: 0o600 });
    fs.renameSync(tmp, this.indexPath);
  }

  /** How many pictures `accountId` has uploaded. */
  count(accountId: number): number {
    return Object.values(this.readIndex().owners).filter((owners) => owners.includes(accountId)).length;
  }

  save(accountId: number, body: Buffer): SaveResult {
    if (body.length === 0) return { ok: false, reason: "empty" };
    if (body.length > SIGNATURE_IMAGE_MAX_BYTES) return { ok: false, reason: "tooLarge" };
    const type = detectImageType(body);
    if (!type) return { ok: false, reason: "type" };

    const name = `${crypto.createHash("sha256").update(body).digest("hex").slice(0, 32)}.${type.ext}`;
    const index = this.readIndex();
    const owners = index.owners[name] ?? [];
    if (!owners.includes(accountId)) {
      if (this.count(accountId) >= SIGNATURE_IMAGES_PER_ACCOUNT) return { ok: false, reason: "quota" };
      owners.push(accountId);
      index.owners[name] = owners;
    }
    const file = path.join(this.dir, name);
    if (!fs.existsSync(file)) {
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, body, { mode: 0o600 });
      fs.renameSync(tmp, file);
    }
    this.writeIndex(index);
    return { ok: true, name, type, size: body.length };
  }

  /** The pictures `accountId` uploaded, newest first. */
  list(accountId: number): { name: string; type: SignatureImageType; size: number; uploadedAt: number }[] {
    const out: { name: string; type: SignatureImageType; size: number; uploadedAt: number }[] = [];
    for (const [name, owners] of Object.entries(this.readIndex().owners)) {
      if (!owners.includes(accountId) || !NAME_RE.test(name)) continue;
      try {
        const stat = fs.statSync(path.join(this.dir, name));
        out.push({
          name,
          type: TYPES[name.slice(name.lastIndexOf(".") + 1) as SignatureImageType["ext"]],
          size: stat.size,
          uploadedAt: stat.mtimeMs,
        });
      } catch {
        // The file is gone: leave it out.
      }
    }
    return out.sort((a, b) => b.uploadedAt - a.uploadedAt);
  }

  /**
   * Takes `name` out of `accountId`'s pictures. The file itself goes once nobody
   * else has uploaded the same picture. False when it wasn't theirs.
   */
  remove(accountId: number, name: string): boolean {
    if (!NAME_RE.test(name)) return false;
    const index = this.readIndex();
    const owners = index.owners[name];
    if (!owners || !owners.includes(accountId)) return false;
    const rest = owners.filter((id) => id !== accountId);
    if (rest.length > 0) {
      index.owners[name] = rest;
    } else {
      delete index.owners[name];
      try {
        fs.unlinkSync(path.join(this.dir, name));
      } catch {
        // Already gone.
      }
    }
    this.writeIndex(index);
    return true;
  }

  /** The stored picture called `name`, or null: an unknown name, or one that isn't ours. */
  read(name: string): { data: Buffer; type: SignatureImageType } | null {
    if (!NAME_RE.test(name)) return null;
    try {
      const data = fs.readFileSync(path.join(this.dir, name));
      const type = TYPES[name.slice(name.lastIndexOf(".") + 1) as SignatureImageType["ext"]];
      return { data, type };
    } catch {
      return null;
    }
  }
}
