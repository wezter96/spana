/** Keep atob's malformed-input checks while copying the decoded binary string in bulk. */
export function decodeScreenshot(base64: string): Uint8Array {
  return Buffer.from(atob(base64), "latin1");
}

export function screenshotMime(bytes: Uint8Array): "image/jpeg" | "image/png" {
  return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? "image/jpeg" : "image/png";
}
