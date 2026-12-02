/** Shared runtime platform detection for macOS / Linux / Windows UI adaptations. */

const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";

export const IS_MAC = /Macintosh|Mac OS X|macOS/i.test(ua);
export const IS_LINUX = /Linux/i.test(ua) && !/jsdom/i.test(ua);

/** Label for the primary OS super/meta modifier key on non-macOS platforms. */
export function nonMacSuperLabel(linux = IS_LINUX): string {
	return linux ? "Super" : "Win";
}
