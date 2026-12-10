// A signature's picture: kept by what the file really is, named after its
// content, and limited per account.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  detectImageType,
  SIGNATURE_IMAGE_MAX_BYTES,
  SIGNATURE_IMAGES_PER_ACCOUNT,
  SignatureImages,
} from "../../src/signatureImages.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-body")]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpeg-body")]);
const GIF = Buffer.from("GIF89a-gif-body");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([1, 2, 3, 4]), Buffer.from("WEBPVP8 ")]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

let dir: string;
let images: SignatureImages;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sig-img-"));
  images = new SignatureImages(dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("detectImageType", () => {
  it("knows PNG, JPEG, GIF and WebP by their first bytes", () => {
    expect(detectImageType(PNG)?.mime).toBe("image/png");
    expect(detectImageType(JPEG)?.mime).toBe("image/jpeg");
    expect(detectImageType(GIF)?.mime).toBe("image/gif");
    expect(detectImageType(WEBP)?.mime).toBe("image/webp");
  });

  it("refuses SVG, text, and files too short to tell", () => {
    expect(detectImageType(SVG)).toBeNull();
    expect(detectImageType(Buffer.from("hello"))).toBeNull();
    expect(detectImageType(Buffer.alloc(0))).toBeNull();
    expect(detectImageType(Buffer.from([0xff, 0xd8]))).toBeNull();
  });
});

describe("SignatureImages", () => {
  it("stores a picture under a name made from its content and reads it back", () => {
    const saved = images.save(1, PNG);
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.name).toMatch(/^[0-9a-f]{32}\.png$/);
    const found = images.read(saved.name);
    expect(found?.type.mime).toBe("image/png");
    expect(found?.data.equals(PNG)).toBe(true);
  });

  it("gives the same picture the same name, and counts it once per account", () => {
    const a = images.save(1, PNG);
    const b = images.save(1, PNG);
    const c = images.save(2, PNG);
    expect(a.ok && b.ok && c.ok).toBe(true);
    if (!(a.ok && b.ok && c.ok)) return;
    expect(b.name).toBe(a.name);
    expect(c.name).toBe(a.name);
    expect(images.count(1)).toBe(1);
    expect(images.count(2)).toBe(1);
  });

  it("goes by the bytes: a file that says it is a PNG but is an SVG is refused", () => {
    expect(images.save(1, SVG)).toEqual({ ok: false, reason: "type" });
  });

  it("refuses an empty body and one over the limit", () => {
    expect(images.save(1, Buffer.alloc(0))).toEqual({ ok: false, reason: "empty" });
    const big = Buffer.concat([PNG, Buffer.alloc(SIGNATURE_IMAGE_MAX_BYTES)]);
    expect(images.save(1, big)).toEqual({ ok: false, reason: "tooLarge" });
  });

  it("stops an account at its limit, but still lets it upload what it has", () => {
    const first = images.save(1, PNG);
    for (let i = 1; i < SIGNATURE_IMAGES_PER_ACCOUNT; i++) {
      expect(images.save(1, Buffer.concat([PNG, Buffer.from(`extra-${i}`)])).ok).toBe(true);
    }
    expect(images.save(1, Buffer.concat([PNG, Buffer.from("one-too-many")]))).toEqual({ ok: false, reason: "quota" });
    expect(images.save(1, PNG)).toEqual(first);
    // Another account has its own room.
    expect(images.save(2, Buffer.concat([PNG, Buffer.from("one-too-many")])).ok).toBe(true);
  });

  it("serves only names it made: no paths, no other extensions, nothing unknown", () => {
    images.save(1, PNG);
    for (const name of ["../index.json", "index.json", "a.png", `${"0".repeat(32)}.svg`, `${"0".repeat(32)}.png`, "..%2F..%2Fx.png"]) {
      expect(images.read(name)).toBeNull();
    }
  });

  it("lists only the account's own pictures", () => {
    const a = images.save(1, PNG);
    const b = images.save(1, JPEG);
    images.save(2, GIF);
    if (!a.ok || !b.ok) throw new Error("save failed");
    const mine = images.list(1);
    expect(mine.map((i) => i.name).sort()).toEqual([a.name, b.name].sort());
    expect(mine.find((i) => i.name === a.name)).toMatchObject({ size: PNG.length, type: { mime: "image/png" } });
    expect(images.list(3)).toEqual([]);
  });

  it("removes a picture for its owner only, and deletes the file once nobody has it", () => {
    const saved = images.save(1, PNG);
    images.save(2, PNG);
    if (!saved.ok) throw new Error("save failed");
    expect(images.remove(3, saved.name)).toBe(false);
    expect(images.remove(1, saved.name)).toBe(true);
    expect(images.list(1)).toEqual([]);
    // Account 2 still has it, so it is still served.
    expect(images.read(saved.name)).not.toBeNull();
    expect(images.remove(2, saved.name)).toBe(true);
    expect(images.read(saved.name)).toBeNull();
    expect(images.remove(2, saved.name)).toBe(false);
  });

  it("refuses to remove a name it didn't make", () => {
    expect(images.remove(1, "../index.json")).toBe(false);
  });

  it("keeps its pictures across a restart", () => {
    const saved = images.save(1, JPEG);
    if (!saved.ok) throw new Error("save failed");
    const again = new SignatureImages(dir);
    expect(again.read(saved.name)?.data.equals(JPEG)).toBe(true);
    expect(again.count(1)).toBe(1);
  });
});
