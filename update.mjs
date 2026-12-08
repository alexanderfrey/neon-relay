import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, rename, unlink, writeFile } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const fallbackVersion = '0.1.3';
export const defaultRepo = 'alexanderfrey/neon-relay';

let cachedLocalVersion = null;

export function readLocalVersion() {
  if (cachedLocalVersion) return cachedLocalVersion;
  if (detectInstallMode() === 'binary') {
    cachedLocalVersion = fallbackVersion;
    return cachedLocalVersion;
  }
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) {
      cachedLocalVersion = pkg.version.trim();
      return cachedLocalVersion;
    }
  } catch {}
  cachedLocalVersion = fallbackVersion;
  return cachedLocalVersion;
}

export function normalizeVersion(raw) {
  return String(raw ?? '').trim().replace(/^v/i, '');
}

export function parseSemver(raw) {
  const clean = normalizeVersion(raw).split('+')[0];
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

export function compareSemver(aRaw, bRaw) {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) {
    const as = normalizeVersion(aRaw);
    const bs = normalizeVersion(bRaw);
    return as === bs ? 0 : (as < bs ? -1 : 1);
  }
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (!a.prerelease.length && !b.prerelease.length) return 0;
  if (!a.prerelease.length) return 1;
  if (!b.prerelease.length) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) < Number(bi) ? -1 : 1;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export function defaultUpdateRepo(env = process.env) {
  const fromEnv = String(env?.NEON_UPDATE_REPO || '').trim();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fromEnv)) return fromEnv;
  return defaultRepo;
}

export function detectInstallMode({
  execPath = process.execPath,
  entryDir = dirname(fileURLToPath(import.meta.url)),
} = {}) {
  const execBase = basename(String(execPath || '')).toLowerCase();
  const isRuntimeHost = /^(?:node|nodejs|bun|deno)(?:\.exe)?$/.test(execBase);
  if (execBase && !isRuntimeHost) return 'binary';
  try {
    if (entryDir && existsSync(join(entryDir, '.git'))) return 'git';
  } catch {}
  return 'npm';
}

export function expectedAssetName(targetPlatform = platform(), targetArch = arch()) {
  const osName = targetPlatform === 'darwin'
    ? 'darwin'
    : targetPlatform === 'linux'
      ? 'linux'
      : targetPlatform === 'win32'
        ? 'win32'
        : targetPlatform;
  const archName = targetArch === 'arm64' ? 'arm64' : targetArch === 'x64' ? 'x64' : targetArch;
  const ext = osName === 'win32' ? '.exe' : '';
  return `neon-${osName}-${archName}${ext}`;
}

async function fetchJsonWithTimeout(url, { fetchImpl = fetch, headers = {}, timeoutMs = 6000, signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(Error('Update check timed out.')), timeoutMs);
  timer.unref?.();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const response = await fetchImpl(url, { headers, signal: controller.signal });
    return response;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function checkForUpdate({
  repo = defaultUpdateRepo(),
  currentVersion = readLocalVersion(),
  fetchImpl = fetch,
  timeoutMs = 6000,
  signal,
  targetPlatform = platform(),
  targetArch = arch(),
  installMode = detectInstallMode(),
} = {}) {
  const current = normalizeVersion(currentVersion);
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `neon-relay/${current}`,
  };
  const assetName = expectedAssetName(targetPlatform, targetArch);

  let latest = null;
  let source = 'release';
  let tagName = null;
  let releaseUrl = `https://github.com/${repo}/releases`;
  let publishedAt = null;
  let releaseNotes = '';
  let asset = null;
  let checksumAsset = null;

  // 1. Primary: GitHub Releases latest endpoint
  const relRes = await fetchJsonWithTimeout(`https://api.github.com/repos/${repo}/releases/latest`, {
    fetchImpl,
    headers,
    timeoutMs,
    signal,
  });

  if (relRes.ok) {
    const data = await relRes.json();
    tagName = String(data?.tag_name || data?.name || '').trim() || null;
    latest = normalizeVersion(tagName || '');
    releaseUrl = String(data?.html_url || releaseUrl);
    publishedAt = data?.published_at || null;
    releaseNotes = String(data?.body || '').trim();
    const assets = Array.isArray(data?.assets) ? data.assets : [];
    const matched = assets.find(a => a?.name === assetName);
    if (matched?.browser_download_url) {
      asset = { name: matched.name, url: matched.browser_download_url, size: matched.size ?? null };
    }
    const sums = assets.find(a => /^SHA256SUMS(?:\.txt)?$/i.test(String(a?.name || '')));
    if (sums?.browser_download_url) {
      checksumAsset = { name: sums.name, url: sums.browser_download_url };
    }
  } else if (relRes.status === 404) {
    // 2. Fallback: latest git tag (when no GitHub Release has been published yet)
    const tagsRes = await fetchJsonWithTimeout(`https://api.github.com/repos/${repo}/tags?per_page=1`, {
      fetchImpl,
      headers,
      timeoutMs,
      signal,
    });
    if (tagsRes.ok) {
      const tags = await tagsRes.json();
      if (Array.isArray(tags) && tags[0]?.name) {
        source = 'tag';
        tagName = String(tags[0].name).trim();
        latest = normalizeVersion(tagName);
        releaseUrl = `https://github.com/${repo}/releases/tag/${encodeURIComponent(tagName)}`;
      }
    }
    // 3. Fallback: main branch package.json
    if (!latest) {
      const pkgRes = await fetchJsonWithTimeout(`https://raw.githubusercontent.com/${repo}/main/package.json`, {
        fetchImpl,
        headers: { 'User-Agent': `neon-relay/${current}` },
        timeoutMs,
        signal,
      });
      if (!pkgRes.ok) {
        throw Error(`Unable to check upstream version (HTTP ${pkgRes.status}).`);
      }
      const pkg = await pkgRes.json();
      if (!pkg?.version) throw Error('Upstream package.json did not contain a version field.');
      source = 'branch';
      latest = normalizeVersion(pkg.version);
      tagName = `v${latest}`;
      releaseUrl = `https://github.com/${repo}`;
    }
  } else {
    throw Error(`GitHub release check failed (HTTP ${relRes.status}).`);
  }

  if (!latest) {
    throw Error('Upstream release did not include a recognizable version.');
  }

  const cmp = compareSemver(current, latest);
  const status = cmp < 0 ? 'update_available' : cmp > 0 ? 'ahead' : 'up_to_date';

  return {
    repo,
    currentVersion: current,
    latestVersion: latest,
    tagName: tagName || `v${latest}`,
    source,
    status,
    releaseUrl,
    publishedAt,
    releaseNotes,
    expectedAsset: assetName,
    asset,
    checksumAsset,
    installMode,
  };
}

function parseChecksumForAsset(checksumsText, assetName) {
  for (const line of String(checksumsText || '').split(/\r?\n/)) {
    const m = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (m && basename(m[2].trim()) === assetName) {
      return m[1].toLowerCase();
    }
  }
  return null;
}

function runExecFile(cmd, args, options = {}) {
  return new Promise((resolveOut, rejectOut) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 2 * 1024 * 1024, ...options }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || stdout || err.message).trim();
        rejectOut(Error(msg || `${cmd} failed`));
      } else {
        resolveOut({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    });
  });
}

export async function applyUpdate(info, {
  execPath = process.execPath,
  entryDir = dirname(fileURLToPath(import.meta.url)),
  fetchImpl = fetch,
  signal,
} = {}) {
  if (!info || typeof info !== 'object') throw Error('Missing update check info.');
  const mode = info.installMode || detectInstallMode({ execPath, entryDir });

  if (mode === 'git') {
    const { stdout: statusOut } = await runExecFile('git', ['status', '--porcelain'], { cwd: entryDir });
    if (statusOut.trim()) {
      throw Error('Cannot auto-pull in a dirty git checkout. Commit or stash local changes first, then run git pull.');
    }
    const { stdout: pullOut } = await runExecFile('git', ['pull', '--ff-only'], { cwd: entryDir });
    cachedLocalVersion = null;
    const newVersion = readLocalVersion();
    return {
      applied: true,
      mode: 'git',
      version: newVersion,
      detail: pullOut.trim() || 'Updated via git pull --ff-only.',
      restartRequired: true,
    };
  }

  if (mode === 'npm') {
    return {
      applied: false,
      mode: 'npm',
      command: 'npm install -g neon-relay@latest',
      detail: 'Run `npm install -g neon-relay@latest` to update your global npm installation.',
      restartRequired: false,
    };
  }

  // Standalone binary atomic self-update with SHA-256 verification
  if (!info.asset?.url) {
    throw Error(`No release binary found for ${info.expectedAsset}. Download manually from ${info.releaseUrl}`);
  }
  const headers = { 'User-Agent': `neon-relay/${info.currentVersion}` };
  const binRes = await fetchJsonWithTimeout(info.asset.url, { fetchImpl, headers, timeoutMs: 60_000, signal });
  if (!binRes.ok) throw Error(`Failed to download ${info.asset.name} (HTTP ${binRes.status}).`);
  const binBuf = Buffer.from(await binRes.arrayBuffer());

  if (info.checksumAsset?.url) {
    const sumRes = await fetchJsonWithTimeout(info.checksumAsset.url, { fetchImpl, headers, timeoutMs: 15_000, signal });
    if (!sumRes.ok) throw Error(`Failed to download ${info.checksumAsset.name} (HTTP ${sumRes.status}).`);
    const expectedHash = parseChecksumForAsset(await sumRes.text(), info.asset.name);
    if (!expectedHash) {
      throw Error(`Checksum for ${info.asset.name} not found in ${info.checksumAsset.name}; aborting update.`);
    }
    const actualHash = createHash('sha256').update(binBuf).digest('hex');
    if (actualHash !== expectedHash) {
      throw Error(`SHA-256 mismatch for ${info.asset.name} (expected ${expectedHash.slice(0, 12)}…, got ${actualHash.slice(0, 12)}…).`);
    }
  }

  const tmpPath = join(dirname(execPath), `.neon-update-${process.pid}-${Date.now()}.tmp`);
  try {
    await writeFile(tmpPath, binBuf, { mode: 0o755 });
    await chmod(tmpPath, 0o755);
    await rename(tmpPath, execPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }

  return {
    applied: true,
    mode: 'binary',
    version: info.latestVersion,
    verifiedSha256: Boolean(info.checksumAsset?.url),
    detail: `Installed v${info.latestVersion} to ${execPath}.`,
    restartRequired: true,
  };
}

export function formatUpdateSource(source) {
  if (source === 'release') return 'GitHub Release';
  if (source === 'tag') return 'GitHub Tag';
  return 'GitHub main';
}

export function formatUpdateCheckTerminal(info, style) {
  const src = formatUpdateSource(info.source);
  const lines = [];
  if (info.status === 'update_available') {
    lines.push(`${style.attention('◆')} ${style.strong('Update available')}`);
  } else if (info.status === 'ahead') {
    lines.push(`${style.accent('◆')} ${style.strong('Local version is ahead of upstream')}`);
  } else {
    lines.push(`${style.success('✓')} ${style.strong('Up to date')}`);
  }
  lines.push(`  ${style.muted('Current: ')} v${info.currentVersion}`);
  lines.push(`  ${style.muted('Upstream:')} v${info.latestVersion} ${style.muted(`(${src})`)}`);
  if (info.releaseUrl) {
    lines.push(`  ${style.muted('Release: ')} ${info.releaseUrl}`);
  }
  if (info.status === 'update_available') {
    const hint = info.installMode === 'binary' && info.asset
      ? 'Run /update apply to download and install the new binary.'
      : info.installMode === 'git'
        ? 'Run /update apply (or git pull) to update this checkout.'
        : 'Run npm install -g neon-relay@latest to update.';
    lines.push(`  ${style.muted(hint)}`);
  }
  return lines.join('\n');
}
