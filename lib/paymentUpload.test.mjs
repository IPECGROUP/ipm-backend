import test from "node:test";
import assert from "node:assert/strict";
import { validateUpload } from "./uploadSecurity.js";

test("payment attachments accept JPEG aliases only with a JPEG signature", () => {
  const buffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0]);
  for (const name of ["receipt.jfif", "receipt.JFIF", "receipt.jifi", "receipt.JiFi"]) {
    const input = { name, size: buffer.length, buffer, profile: "payment" };
    assert.deepEqual(validateUpload(input), { ok: true, originalName: name, extension: ".jpg", mimeType: "image/jpeg" });
    assert.equal(validateUpload({ ...input, buffer: Buffer.from("not a photo") }).ok, false);
    assert.equal(validateUpload({ ...input, profile: "documents" }).ok, false);
  }
});
