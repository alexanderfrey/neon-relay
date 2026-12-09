import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { terminal } from './terminal.mjs';
import {
  applyUpdate,
  checkForUpdate,
  compareSemver,
  detectInstallMode,
  expectedAssetName,
  formatByteSize,
  formatDownloadProgressBar,
  formatUpdateCheckTerminal,
  readLocalVersion,
} from './update.mjs';

test('compareSemver handles major/minor/patch, v prefixes, and prereleases', () => {
  assert.equal(compareSemver('0.1.0', 'v0.1.0'), 0);
  assert.equal(compareSemver('0.1.0', '0.2.0'), -1);
  assert.equal(compareSemver('1.0.0', '0.9.9'), 1);
  assert.equal(compareSemver('0.2.0-rc.1', '0.2.0'), -1);
  assert.equal(compareSemver('0.2.0-rc.2', '0.2.0-rc.1'), 1);
  assert.match(readLocalVersion(), /^\d+\.\d+\.\d+/);
});

test('checkForUpdate compares local version against GitHub Release, falls back to tags/main, and formats output', async () => {
  const plain = terminal(new PassThrough());

  // 1. GitHub Release available with matching platform asset
  const info = await checkForUpdate({
    repo: 'acme/neon-relay',
    currentVersion: '0.1.0',
    targetPlatform: 'darwin',
    targetArch: 'arm64',
    installMode: 'binary',
    fetchImpl: async url => {
      assert.match(url, /\/repos\/acme\/neon-relay\/releases\/latest$/);
      return new Response(JSON.stringify({
        tag_name: 'v0.3.0',
        html_url: 'https://github.com/acme/neon-relay/releases/tag/v0.3.0',
        published_at: '2026-03-20T00:00:00Z',
        body: 'Release notes',
        assets: [
          { name: 'neon-darwin-arm64', browser_download_url: 'https://example.test/neon-darwin-arm64', size: 1234 },
          { name: 'SHA256SUMS.txt', browser_download_url: 'https://example.test/SHA256SUMS.txt' },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(info.status, 'update_available');
  assert.equal(info.source, 'release');
  assert.equal(info.currentVersion, '0.1.0');
  assert.equal(info.latestVersion, '0.3.0');
  assert.equal(info.asset.name, 'neon-darwin-arm64');
  assert.equal(info.checksumAsset.name, 'SHA256SUMS.txt');

  const rendered = formatUpdateCheckTerminal(info, plain);
  assert.match(rendered, /Update available/);
  assert.match(rendered, /Current:\s+v0\.1\.0/);
  assert.match(rendered, /Upstream:\s+v0\.3\.0 \(GitHub Release\)/);
  assert.match(rendered, /\/update apply/);

  // 2. Fallback when no GitHub Releases exist yet (404 -> tags -> main package.json)
  const fallback = await checkForUpdate({
    repo: 'acme/neon-relay',
    currentVersion: '0.1.0',
    installMode: 'git',
    fetchImpl: async url => {
      if (url.endsWith('/releases/latest')) return new Response('Not Found', { status: 404 });
      if (url.includes('/tags?')) return new Response('[]', { status: 200 });
      if (url.endsWith('/main/package.json')) {
        return new Response(JSON.stringify({ version: '0.1.0' }), { status: 200 });
      }
      throw Error('Unexpected URL: ' + url);
    },
  });
  assert.equal(fallback.status, 'up_to_date');
  assert.equal(fallback.source, 'branch');
  assert.match(formatUpdateCheckTerminal(fallback, plain), /Up to date/);
});

test('applyUpdate verifies SHA-256 and atomically replaces standalone binary, rejecting bad checksums', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-self-update-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const binPath = join(dir, 'neon');
  await writeFile(binPath, 'old-binary-v0.1.0', 'utf8');
  assert.equal(detectInstallMode({ execPath: binPath, entryDir: dir }), 'binary');
  assert.equal(expectedAssetName('linux', 'x64'), 'neon-linux-x64');

  const newBytes = Buffer.from('#!/bin/sh\necho "neon-relay v0.2.0"\n', 'utf8');
  const goodHash = createHash('sha256').update(newBytes).digest('hex');

  const info = {
    currentVersion: '0.1.0',
    latestVersion: '0.2.0',
    status: 'update_available',
    installMode: 'binary',
    expectedAsset: 'neon-linux-x64',
    asset: { name: 'neon-linux-x64', url: 'https://example.test/neon-linux-x64' },
    checksumAsset: { name: 'SHA256SUMS.txt', url: 'https://example.test/SHA256SUMS.txt' },
  };

  // Reject SHA-256 mismatch without touching existing binary
  await assert.rejects(
    applyUpdate(info, {
      execPath: binPath,
      entryDir: dir,
      fetchImpl: async url => {
        if (url.endsWith('neon-linux-x64')) return new Response(newBytes, { status: 200 });
        return new Response(`${'0'.repeat(64)}  neon-linux-x64\n`, { status: 200 });
      },
    }),
    /SHA-256 mismatch/,
  );
  assert.equal(await readFile(binPath, 'utf8'), 'old-binary-v0.1.0');

  // Succeed with valid SHA-256 checksum
  const res = await applyUpdate(info, {
    execPath: binPath,
    entryDir: dir,
    fetchImpl: async url => {
      if (url.endsWith('neon-linux-x64')) return new Response(newBytes, { status: 200 });
      return new Response(`${goodHash}  neon-linux-x64\n`, { status: 200 });
    },
  });
  assert.equal(res.applied, true);
  assert.equal(res.verifiedSha256, true);
  assert.equal(await readFile(binPath, 'utf8'), newBytes.toString('utf8'));
});

test('applyUpdate streams progress events and formatDownloadProgressBar renders bar, sizes, and stages', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-progress-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const binPath = join(dir, 'neon');
  await writeFile(binPath, 'old', 'utf8');
  const chunk1 = Buffer.alloc(64 * 1024, 0x61);
  const chunk2 = Buffer.alloc(64 * 1024, 0x62);
  const fullBuf = Buffer.concat([chunk1, chunk2]);
  const hash = createHash('sha256').update(fullBuf).digest('hex');

  const plain = terminal(new PassThrough());
  assert.equal(formatByteSize(512), '512 B');
  assert.equal(formatByteSize(2048), '2 KB');
  assert.equal(formatByteSize(12.5 * 1024 * 1024), '12.5 MB');

  const barLine = formatDownloadProgressBar({
    stage: 'downloading',
    assetName: 'neon-darwin-arm64',
    receivedBytes: 50 * 1024 * 1024,
    totalBytes: 100 * 1024 * 1024,
    elapsedMs: 2500,
    style: plain,
    width: 100,
  });
  assert.match(barLine, /Downloading neon-darwin-arm64/);
  assert.match(barLine, /█+░+/);
  assert.match(barLine, /50%/);
  assert.match(barLine, /50\.0 MB \/ 100\.0 MB/);
  assert.match(barLine, /20\.0 MB\/s/);
  assert.match(formatDownloadProgressBar({ stage: 'verifying', style: plain }), /Verifying SHA-256/);
  assert.match(formatDownloadProgressBar({ stage: 'installing', version: '0.1.4', style: plain }), /Installing v0\.1\.4/);

  const info = {
    currentVersion: '0.1.3',
    latestVersion: '0.1.4',
    status: 'update_available',
    source: 'release',
    installMode: 'binary',
    expectedAsset: 'neon-darwin-arm64',
    asset: { name: 'neon-darwin-arm64', url: 'https://example.test/neon-darwin-arm64', size: fullBuf.length },
    checksumAsset: { name: 'SHA256SUMS.txt', url: 'https://example.test/SHA256SUMS.txt' },
  };
  assert.ok(!formatUpdateCheckTerminal(info, plain, { showHint: false }).includes('/update apply'));

  const stages = [];
  const res = await applyUpdate(info, {
    execPath: binPath,
    entryDir: dir,
    onProgress: ev => stages.push(ev),
    fetchImpl: async url => {
      if (url.endsWith('neon-darwin-arm64')) {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(chunk1);
            controller.enqueue(chunk2);
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'content-length': String(fullBuf.length) },
        });
      }
      return new Response(`${hash}  neon-darwin-arm64\n`, { status: 200 });
    },
  });

  assert.equal(res.applied, true);
  assert.ok(stages.some(s => s.stage === 'downloading' && s.receivedBytes === fullBuf.length && s.totalBytes === fullBuf.length));
  assert.ok(stages.some(s => s.stage === 'verifying'));
  assert.ok(stages.some(s => s.stage === 'installing'));
  assert.deepEqual(await readFile(binPath), fullBuf);
});

test('checkForUpdate prefers .gz release assets and applyUpdate verifies SHA-256 then decompresses', async t => {
  const { gzipSync } = await import('node:zlib');
  const dir = await mkdtemp(join(tmpdir(), 'neon-gz-update-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const binPath = join(dir, 'neon');
  await writeFile(binPath, 'old-binary', 'utf8');
  const rawBinary = Buffer.from('#!/bin/sh\necho "neon-relay v0.2.0"\n' + 'x'.repeat(8192), 'utf8');
  const gzBinary = gzipSync(rawBinary);
  const gzHash = createHash('sha256').update(gzBinary).digest('hex');

  const info = await checkForUpdate({
    repo: 'acme/neon-relay',
    currentVersion: '0.1.3',
    targetPlatform: 'darwin',
    targetArch: 'arm64',
    installMode: 'binary',
    fetchImpl: async () => new Response(JSON.stringify({
      tag_name: 'v0.2.0',
      html_url: 'https://github.com/acme/neon-relay/releases/tag/v0.2.0',
      assets: [
        { name: 'neon-darwin-arm64', browser_download_url: 'https://example.test/neon-darwin-arm64', size: rawBinary.length },
        { name: 'neon-darwin-arm64.gz', browser_download_url: 'https://example.test/neon-darwin-arm64.gz', size: gzBinary.length },
        { name: 'SHA256SUMS.txt', browser_download_url: 'https://example.test/SHA256SUMS.txt' },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });

  assert.equal(info.asset.name, 'neon-darwin-arm64.gz');
  assert.equal(info.asset.compressed, true);

  const stages = [];
  const res = await applyUpdate(info, {
    execPath: binPath,
    entryDir: dir,
    onProgress: ev => stages.push(ev.stage),
    fetchImpl: async url => {
      if (url.endsWith('neon-darwin-arm64.gz')) {
        return new Response(gzBinary, { status: 200, headers: { 'content-length': String(gzBinary.length) } });
      }
      return new Response(`${gzHash}  neon-darwin-arm64.gz\n`, { status: 200 });
    },
  });

  assert.equal(res.applied, true);
  assert.equal(res.verifiedSha256, true);
  assert.ok(stages.includes('downloading'));
  assert.ok(stages.includes('verifying'));
  assert.ok(stages.includes('extracting'));
  assert.ok(stages.includes('installing'));
  assert.deepEqual(await readFile(binPath), rawBinary);
});

test('applyUpdate rejects truncated downloads when received bytes do not match content-length', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'neon-trunc-update-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const binPath = join(dir, 'neon');
  await writeFile(binPath, 'old-binary', 'utf8');
  const info = {
    currentVersion: '0.1.0',
    latestVersion: '0.2.0',
    status: 'update_available',
    installMode: 'binary',
    expectedAsset: 'neon-darwin-arm64',
    asset: { name: 'neon-darwin-arm64', url: 'https://example.test/neon-darwin-arm64' },
    checksumAsset: null,
  };

  await assert.rejects(
    applyUpdate(info, {
      execPath: binPath,
      entryDir: dir,
      fetchImpl: async () => {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from('partial'));
            controller.close();
          },
        });
        return new Response(body, { status: 200, headers: { 'content-length': '1024' } });
      },
    }),
    /Truncated download/,
  );
  assert.equal(await readFile(binPath, 'utf8'), 'old-binary');
});
