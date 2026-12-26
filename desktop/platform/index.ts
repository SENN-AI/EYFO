/** Supported native targets. Resolve OS-specific behavior here as it is added. */
export type DesktopPlatform =
  | { readonly platform: 'darwin'; readonly arch: 'arm64' }
  | { readonly platform: 'win32'; readonly arch: 'x64' }
