/** RFC 4648 lowercase base32 alphabet used by Grok Bot persistence `.blob`/`.kblob` filenames. */
export const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** Encodes bytes to lowercase unpadded RFC 4648 base32. */
export function encodeBase32(bytes: Uint8Array): string {
  let bitBuffer = 0;
  let bitCount = 0;
  let encoded = "";

  for (const byte of bytes) {
    bitBuffer = (bitBuffer << 8) | byte;
    bitCount += 8;
    while (bitCount >= 5) {
      bitCount -= 5;
      encoded += BASE32_ALPHABET[(bitBuffer >> bitCount) & 0x1f] ?? "";
    }
  }

  if (bitCount > 0) {
    encoded += BASE32_ALPHABET[(bitBuffer << (5 - bitCount)) & 0x1f] ?? "";
  }

  return encoded;
}
