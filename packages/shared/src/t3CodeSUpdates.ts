import product from "../../../t3-code-s.config.json" with { type: "json" };

export const T3_CODE_S_RELEASES_URL = `https://github.com/${product.updateRepository}/releases`;
export const T3_CODE_S_WINDOWS_UPDATE_URL = `${T3_CODE_S_RELEASES_URL}/download/${product.windowsUpdateFeedTag}`;
export const T3_CODE_S_MACOS_UPDATE_URL = `${T3_CODE_S_RELEASES_URL}/download/${product.macosUpdateFeedTag}`;
// Linux updates in the app only from the .deb package; AppImage releases are downloaded by hand.
export const T3_CODE_S_LINUX_UPDATE_URL = `${T3_CODE_S_RELEASES_URL}/download/${product.linuxUpdateFeedTag}`;

// The nightly portion records our upstream baseline; S releases use one curated update channel.
export const isT3CodeSVersion = (version: string): boolean =>
  /^\d+\.\d+\.\d+(?:-nightly\.\d{8}\.\d+)?-s\.\d+$/.test(version);
