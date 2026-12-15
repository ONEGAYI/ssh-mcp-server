// Keep SSH startup lazy while leaving literal CommonJS imports visible to
// the ZCode bundler. The normal tsc build still resolves installed packages.
export function loadSsh2(): typeof import("ssh2") { return require("ssh2"); }
export function loadSocks(): typeof import("socks") { return require("socks"); }
