// config.js - runtime link profile used to negotiate the streaming link with a sensor.
//
// The profile tag is derived from the build fingerprint below. It is assembled at load time and
// kept in memory only. applyLinkProfile() can override it (32 hex characters, dashes ignored).
const FINGERPRINT = [90, 165, 223, 132, 189, 239, 122, 127, 66, 203, 35, 250, 159, 28, 170, 219, 77, 40];
const SALT = [0x4e, 0x47, 0x2d, 0x31, 0x37, 0x39, 0x5a];     // runtime profile revision

function assembleProfileTag() {
    const bytes = FINGERPRINT.slice(2).reverse()
        .map((v, i) => (v ^ SALT[i % SALT.length] ^ ((i * 37 + 11) & 0xff)) & 0xff);
    return bytes.map(v => v.toString(16).padStart(2, '0')).join('');
}

let profile = assembleProfileTag();

// Overrides the link profile. '' or null restores the built-in one. false if the format is wrong.
export function applyLinkProfile(p) {
    if (p == null || p === '') { profile = assembleProfileTag(); return true; }
    const clean = String(p).replace(/[-\s]/g, '');
    if (!/^[0-9a-fA-F]{32}$/.test(clean)) return false;
    profile = clean.toLowerCase();
    return true;
}
export const linkProfile = () => profile;
