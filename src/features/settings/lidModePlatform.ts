export const LID_MODE_SECTION = "lid-mode";
export const supportsLidMode = typeof navigator !== "undefined" &&
	/Macintosh|Mac OS X|macOS/i.test(navigator.userAgent) &&
	!/iPad|iPhone|iPod/i.test(navigator.userAgent) && (navigator.maxTouchPoints ?? 0) <= 1;
