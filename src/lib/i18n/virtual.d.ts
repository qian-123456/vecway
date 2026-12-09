declare module "virtual:i18n-locale/zh-CN" {
	const dict: Record<string, string>;
	export default dict;
}

declare module "virtual:i18n-locale/en-US" {
	const dict: Record<string, string>;
	export default dict;
}

declare module "virtual:i18n-test-preload" {
	export const PRELOADED_DICTS: {
		"zh-CN": Record<string, string>;
		"en-US": Record<string, string>;
	} | null;
}
