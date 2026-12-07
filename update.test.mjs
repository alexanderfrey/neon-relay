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
