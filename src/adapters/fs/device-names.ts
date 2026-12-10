/**
 * Windows device names.
 *
 * `CON`, `NUL`, `COM1`… are special in *every* directory: opening one talks to
 * a device, not to a file inside the workspace. A model-supplied path is
 * untrusted, and reading a device can block the process, so such names are
 * refused before any filesystem call. Trailing dots and spaces are stripped
 * because Windows resolves `CON.` and `CON ` to the same device.
 */

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** True when any path segment names a Windows device. */
export function hasWindowsDeviceName(path: string): boolean {
  return path
    .split(/[\\/]+/)
    .map((segment) => segment.replace(/[. ]+$/g, ""))
    .some((segment) => RESERVED.test(segment));
}