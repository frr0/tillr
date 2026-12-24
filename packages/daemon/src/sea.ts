/** True when running inside a Node.js Single Executable Application (SEA) binary. */
export function isNodeSea(): boolean {
  try {
    const sea = process.getBuiltinModule?.('node:sea') as { isSea(): boolean } | undefined;
    return sea?.isSea() ?? false;
  } catch {
    return false;
  }
}
