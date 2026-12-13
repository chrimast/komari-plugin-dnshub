// Komari's runtime has Node-style `crypto` but no WebCrypto (crypto.subtle) or TextEncoder, so the
// signing helpers of CF-Monitor's src/dnshub/crypto.js are re-implemented on top of require("crypto").
// Names, argument order and return types are unchanged; every function stays async so callers are untouched.
const nodeCrypto = require("crypto");
function raw(buffer) { return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength); }
function toBuffer(value) { return Buffer.isBuffer(value) ? value : (value instanceof ArrayBuffer ? Buffer.from(value) : (ArrayBuffer.isView(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : Buffer.from(String(value), "utf8"))); }
async function hmacSha1Base64(secret, data) { return nodeCrypto.createHmac("sha1", toBuffer(secret)).update(toBuffer(data)).digest("base64"); }
async function hmacSha256Raw(secret, data) { return raw(nodeCrypto.createHmac("sha256", toBuffer(secret)).update(toBuffer(data)).digest()); }
async function hmacSha256Hex(secret, data) { return nodeCrypto.createHmac("sha256", toBuffer(secret)).update(toBuffer(data)).digest("hex"); }
async function sha256Hex(data) { return nodeCrypto.createHash("sha256").update(toBuffer(data)).digest("hex"); }
function bytesToBase64Url(bytes) { return toBuffer(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, ""); }
function base64UrlToBytes(text) { return new Uint8Array(Buffer.from(String(text).replace(/-/g, "+").replace(/_/g, "/"), "base64")); }
export { base64UrlToBytes, bytesToBase64Url, hmacSha1Base64, hmacSha256Hex, hmacSha256Raw, sha256Hex };
