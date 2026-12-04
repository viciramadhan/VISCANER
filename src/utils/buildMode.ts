/**
 * Compile-time build mode flag.
 * Vite statically replaces `import.meta.env.DEV` with `false` during production builds,
 * allowing Rollup/Rolldown to completely tree-shake developer diagnostics out of production JS/APK bundles.
 */
export const IS_DEV_BUILD: boolean = Boolean(import.meta.env.DEV);

export function isDeveloperModeEnabled(devFlag: boolean = IS_DEV_BUILD): boolean {
  return devFlag === true;
}
