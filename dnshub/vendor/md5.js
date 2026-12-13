// MD5 via the runtime's crypto module (CF-Monitor ships a hand-written implementation that needs TextEncoder).
const nodeCrypto = require("crypto");
function md5Hex(text) { return nodeCrypto.createHash("md5").update(Buffer.from(String(text), "utf8")).digest("hex"); }
export { md5Hex };
