import { debug } from "../utils/debug";

/**
 * Version manifest feed. Muskeg Hub publishes none, so there is no default: the upstream
 * feed would report upstream Craft Agents versions and send fork users' requests upstream.
 * Set CRAFT_VERSIONS_URL (or MUSKEG_VERSIONS_URL) to a compatible feed to enable it.
 * Read per call so the env alias layer and tests apply.
 */
function versionsUrl(): string | null {
    return process.env.CRAFT_VERSIONS_URL?.trim().replace(/\/+$/, '') || null;
}

export async function getLatestVersion(): Promise<string | null> {
    const VERSIONS_URL = versionsUrl();
    if (!VERSIONS_URL) return null;
    try {
      const response = await fetch(`${VERSIONS_URL}/latest`);
      const data = await response.json();
      const version = (data as { version?: string }).version;
      if (typeof version !== 'string') {
        debug('[manifest] Latest version is not a valid string');
        return null;
      }
      return version ?? null;
    } catch (error) {
      debug(`[manifest] Failed to get latest version: ${error}`);
    }
    return null;
}

export async function getManifest(version: string): Promise<VersionManifest | null> {
    const VERSIONS_URL = versionsUrl();
    if (!VERSIONS_URL) return null;
    try {
        const url = `${VERSIONS_URL}/${version}/manifest.json`;
        debug(`[manifest] Getting manifest for version: ${url}`);
        const response = await fetch(url);
        const data = await response.json();
        return data as VersionManifest;
    } catch (error) {
        debug(`[manifest] Failed to get manifest: ${error}`);
    }
    return null;
}


export interface BinaryInfo {
  url: string;
  sha256: string;
  size: number;
  filename?: string;
}

export interface VersionManifest {
  version: string;
  build_time: string;
  build_timestamp: number;
  binaries: Record<string, BinaryInfo>;
}
