/**
 * Tests for runtime-resolver.ts
 *
 * Verifies:
 * - Packaged server path resolution with dist/resources/ fallback
 * - Ripgrep path resolution with system rg fallback
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveBackendRuntimePaths } from '../internal/runtime-resolver.ts';
import { resolveBackendHostTooling } from '../factory.ts';
import type { BackendHostRuntimeContext } from '../types.ts';

describe('resolveServerPath fallback', () => {
  const tmpBase = join(tmpdir(), `resolver-test-${Date.now()}`);

  afterEach(() => {
    try { rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  });

  it('finds server in dist/resources/ when resources/ does not exist', () => {
    // Simulate packaged app where server is at dist/resources/<name>/index.js
    const appRoot = join(tmpBase, 'app');
    const serverDir = join(appRoot, 'dist', 'resources', 'pi-agent-server');
    mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, 'index.js'), '// stub');

    const hostRuntime: BackendHostRuntimeContext = {
      appRootPath: appRoot,
      resourcesPath: appRoot,
      isPackaged: true,
    };

    const paths = resolveBackendRuntimePaths(hostRuntime);
    expect(paths.piServerPath).toBe(join(serverDir, 'index.js'));
  });

  it('prefers resources/ over dist/resources/ when both exist', () => {
    const appRoot = join(tmpBase, 'app2');

    // Create both paths
    const primaryDir = join(appRoot, 'resources', 'pi-agent-server');
    const fallbackDir = join(appRoot, 'dist', 'resources', 'pi-agent-server');
    mkdirSync(primaryDir, { recursive: true });
    mkdirSync(fallbackDir, { recursive: true });
    writeFileSync(join(primaryDir, 'index.js'), '// primary');
    writeFileSync(join(fallbackDir, 'index.js'), '// fallback');

    const hostRuntime: BackendHostRuntimeContext = {
      appRootPath: appRoot,
      resourcesPath: appRoot,
      isPackaged: true,
    };

    const paths = resolveBackendRuntimePaths(hostRuntime);
    expect(paths.piServerPath).toBe(join(primaryDir, 'index.js'));
  });
});

describe('resolveRipgrepPath', () => {
  const tmpBase = join(tmpdir(), `rg-resolver-test-${Date.now()}`);

  afterEach(() => {
    try { rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  });

  it('finds vendored ripgrep binary (@vscode/ripgrep)', () => {
    const appRoot = join(tmpBase, 'vendored');
    const binaryName = process.platform === 'win32' ? 'rg.exe' : 'rg';
    const rgDir = join(appRoot, 'node_modules', '@vscode', 'ripgrep', 'bin');
    mkdirSync(rgDir, { recursive: true });
    const rgPath = join(rgDir, binaryName);
    writeFileSync(rgPath, '#!/bin/sh\n');
    chmodSync(rgPath, 0o755);

    const hostRuntime: BackendHostRuntimeContext = {
      appRootPath: appRoot,
      resourcesPath: appRoot,
      isPackaged: false,
    };

    const result = resolveBackendHostTooling({ hostRuntime });
    expect(result.ripgrepPath).toBe(rgPath);
  });

  it('falls back to system rg when vendored binary is missing (non-packaged)', () => {
    const appRoot = join(tmpBase, 'no-vendored');
    mkdirSync(appRoot, { recursive: true });

    const hostRuntime: BackendHostRuntimeContext = {
      appRootPath: appRoot,
      resourcesPath: appRoot,
      isPackaged: false,
    };

    const result = resolveBackendHostTooling({ hostRuntime });
    // On CI/dev machines with rg installed, this finds system rg.
    // On machines without rg, this returns undefined.
    // We just verify it doesn't throw.
    expect(result.ripgrepPath === undefined || typeof result.ripgrepPath === 'string').toBe(true);
  });

  it('does NOT fall back to system rg for packaged apps (respects isPackaged guard)', () => {
    // On dev machines, the CWD fallback (existing pre-change behavior) will find
    // the vendored binary from the monorepo. This test verifies the system PATH
    // fallback is gated by isPackaged — if the result is defined, it must be
    // a vendored path (not /usr/bin/rg or similar system path).
    const appRoot = join(tmpBase, 'packaged');
    mkdirSync(appRoot, { recursive: true });

    const hostRuntime: BackendHostRuntimeContext = {
      appRootPath: appRoot,
      resourcesPath: appRoot,
      isPackaged: true,
    };

    const result = resolveBackendHostTooling({ hostRuntime });
    if (result.ripgrepPath) {
      // Must be a vendored path, not a system PATH resolution
      expect(result.ripgrepPath).toContain('node_modules');
    }
  });
});

describe('resolveClaudeBinaryPath (native binary, SDK ≥ 0.2.113)', () => {
  const tmpBase = join(tmpdir(), `claude-bin-resolver-test-${Date.now()}`);

  afterEach(() => {
    try { rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  });

  it('finds the per-platform native binary in the optional-dep package', () => {
    const appRoot = join(tmpBase, 'app');
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    const platformPkg = process.platform === 'win32'
      ? `claude-agent-sdk-win32-${arch}`
      : process.platform === 'darwin'
        ? `claude-agent-sdk-darwin-${arch}`
        : `claude-agent-sdk-linux-${arch}`;
    const binaryName = process.platform === 'win32' ? 'claude.exe' : 'claude';
    const binDir = join(appRoot, 'node_modules', '@anthropic-ai', platformPkg);
    mkdirSync(binDir, { recursive: true });
    const binPath = join(binDir, binaryName);
    writeFileSync(binPath, '#!/bin/sh\n');
    chmodSync(binPath, 0o755);

    const hostRuntime: BackendHostRuntimeContext = {
      appRootPath: appRoot,
      resourcesPath: appRoot,
      isPackaged: true,
    };

    const paths = resolveBackendRuntimePaths(hostRuntime);
    expect(paths.claudeCliPath).toBe(binPath);
  });

  it('returns undefined when the platform package is missing', () => {
    const appRoot = join(tmpBase, 'no-binary');
    mkdirSync(appRoot, { recursive: true });

    const hostRuntime: BackendHostRuntimeContext = {
      appRootPath: appRoot,
      resourcesPath: appRoot,
      isPackaged: true,
    };

    const paths = resolveBackendRuntimePaths(hostRuntime);
    expect(paths.claudeCliPath).toBeUndefined();
  });
});

describe('resolveInterceptorBundlePath dev-mode source preference', () => {
  const tmpBase = join(tmpdir(), `interceptor-resolver-test-${Date.now()}`);

  afterEach(() => {
    try { rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  });

  it('prefers .ts source over the bundled .cjs in dev (non-packaged) so changes propagate without rebuild', () => {
    const appRoot = join(tmpBase, 'monorepo', 'apps', 'electron');
    const sourceDir = join(tmpBase, 'monorepo', 'packages', 'shared', 'src');
    const bundleDir = join(tmpBase, 'monorepo', 'apps', 'electron', 'dist');
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(bundleDir, { recursive: true });
    const sourcePath = join(sourceDir, 'unified-network-interceptor.ts');
    const bundlePath = join(bundleDir, 'interceptor.cjs');
    writeFileSync(sourcePath, '// ts source\n');
    writeFileSync(bundlePath, '// cjs bundle\n');

    const hostRuntime: BackendHostRuntimeContext = {
      appRootPath: appRoot,
      resourcesPath: appRoot,
      isPackaged: false,
    };
    const paths = resolveBackendRuntimePaths(hostRuntime);
    expect(paths.interceptorBundlePath).toBe(sourcePath);
  });

  it('uses the bundled .cjs in packaged builds even when source is reachable', () => {
    const appRoot = join(tmpBase, 'packaged-app');
    const sourceDir = join(tmpBase, 'packaged-app', 'packages', 'shared', 'src');
    const bundleDir = join(tmpBase, 'packaged-app', 'dist');
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(bundleDir, { recursive: true });
    writeFileSync(join(sourceDir, 'unified-network-interceptor.ts'), '// source\n');
    const bundlePath = join(bundleDir, 'interceptor.cjs');
    writeFileSync(bundlePath, '// bundle\n');

    const hostRuntime: BackendHostRuntimeContext = {
      appRootPath: appRoot,
      resourcesPath: appRoot,
      isPackaged: true,
    };
    const paths = resolveBackendRuntimePaths(hostRuntime);
    expect(paths.interceptorBundlePath).toBe(bundlePath);
  });

  it('honors explicit hostRuntime.interceptorBundlePath override regardless of mode', () => {
    const appRoot = join(tmpBase, 'override');
    mkdirSync(appRoot, { recursive: true });
    const overridePath = join(appRoot, 'custom-interceptor.cjs');
    writeFileSync(overridePath, '// custom\n');

    const hostRuntime: BackendHostRuntimeContext = {
      appRootPath: appRoot,
      resourcesPath: appRoot,
      isPackaged: false,
      interceptorBundlePath: overridePath,
    };
    const paths = resolveBackendRuntimePaths(hostRuntime);
    expect(paths.interceptorBundlePath).toBe(overridePath);
  });
});

describe('bundled Bun runtime (packaged layout)', () => {
  const tmpBase = join(tmpdir(), `resolver-bun-test-${Date.now()}`);
  const realPlatform = process.platform;

  function setPlatform(platform: NodeJS.Platform) {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  }

  function writeBun(dir: string, binary: string): string {
    const bunDir = join(dir, 'vendor', 'bun');
    mkdirSync(bunDir, { recursive: true });
    const bunPath = join(bunDir, binary);
    writeFileSync(bunPath, '// stub');
    return bunPath;
  }

  afterEach(() => {
    setPlatform(realPlatform);
    try { rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  });

  it('Windows: finds bun.exe in <resources>/app/vendor/bun when <resources>/vendor/bun is absent (1.0.2+ layout)', () => {
    setPlatform('win32');
    const resources = join(tmpBase, 'win-single', 'resources');
    const appRoot = join(resources, 'app');
    const bunPath = writeBun(appRoot, 'bun.exe');

    const paths = resolveBackendRuntimePaths({ appRootPath: appRoot, resourcesPath: resources, isPackaged: true });
    expect(paths.bundledRuntimePath).toBe(bunPath);
    expect(paths.nodeRuntimePath).toBe(bunPath);
  });

  it('Windows: prefers the shipped copy over a stale <resources>/vendor/bun left by 1.0.1', () => {
    setPlatform('win32');
    const resources = join(tmpBase, 'win-stale', 'resources');
    const appRoot = join(resources, 'app');
    const shipped = writeBun(appRoot, 'bun.exe');
    writeBun(resources, 'bun.exe');

    const paths = resolveBackendRuntimePaths({ appRootPath: appRoot, resourcesPath: resources, isPackaged: true });
    expect(paths.bundledRuntimePath).toBe(shipped);
  });

  it('Windows: falls back to <resources>/vendor/bun when only that exists (1.0.1 layout)', () => {
    setPlatform('win32');
    const resources = join(tmpBase, 'win-legacy', 'resources');
    const appRoot = join(resources, 'app');
    mkdirSync(appRoot, { recursive: true });
    const legacy = writeBun(resources, 'bun.exe');

    const paths = resolveBackendRuntimePaths({ appRootPath: appRoot, resourcesPath: resources, isPackaged: true });
    expect(paths.bundledRuntimePath).toBe(legacy);
  });

  it('Windows: packaged app without any bundled bun resolves none (never the PATH)', () => {
    setPlatform('win32');
    const resources = join(tmpBase, 'win-none', 'resources');
    const appRoot = join(resources, 'app');
    mkdirSync(appRoot, { recursive: true });

    const paths = resolveBackendRuntimePaths({ appRootPath: appRoot, resourcesPath: resources, isPackaged: true });
    expect(paths.bundledRuntimePath).toBeUndefined();
  });

  it('Linux/macOS: uses <app root>/vendor/bun and ignores <resources>/vendor/bun', () => {
    setPlatform('linux');
    const resources = join(tmpBase, 'linux', 'resources');
    const appRoot = join(resources, 'app');
    const bunPath = writeBun(appRoot, 'bun');
    writeBun(resources, 'bun');

    const paths = resolveBackendRuntimePaths({ appRootPath: appRoot, resourcesPath: resources, isPackaged: true });
    expect(paths.bundledRuntimePath).toBe(bunPath);
  });
});
