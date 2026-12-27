#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d{8})\.(\d+))?$/;

export function formatUtcDateStamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

export function parseReleaseVersion(version) {
  const match = SEMVER_RE.exec(String(version ?? '').trim());
  if (!match) {
    throw new Error(`Invalid @agent-dock/cli version "${version}". Expected X.Y.Z or X.Y.Z-beta.YYYYMMDD.N.`);
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    betaDate: match[4],
    betaSeq: match[5] ? Number(match[5]) : undefined
  };
}

/**
 * Deterministic version bumper for @agent-dock/cli (apps/server/package.json).
 * - beta from stable X.Y.Z         -> X.Y.(Z+1)-beta.YYYYMMDD.1
 * - beta from same-day beta .N     -> X.Y.Z-beta.YYYYMMDD.(N+1)
 * - beta from earlier-day beta     -> X.Y.Z-beta.YYYYMMDD.1
 * - patch from stable X.Y.Z        -> X.Y.(Z+1)
 * - patch from beta X.Y.Z-beta.*   -> X.Y.Z (promotes current beta patch above latest)
 * - minor from any X.Y.Z*          -> X.(Y+1).0
 */
export function computeNextVersion(currentVersion, channel, date = new Date()) {
  const parsed = parseReleaseVersion(currentVersion);
  const stamp = formatUtcDateStamp(date);

  if (channel === 'beta') {
    if (parsed.betaDate !== undefined) {
      const nextSeq = parsed.betaDate === stamp ? (parsed.betaSeq ?? 0) + 1 : 1;
      return `${parsed.major}.${parsed.minor}.${parsed.patch}-beta.${stamp}.${nextSeq}`;
    }
    return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}-beta.${stamp}.1`;
  }

  if (channel === 'patch') {
    const nextPatch = parsed.betaDate !== undefined ? parsed.patch : parsed.patch + 1;
    return `${parsed.major}.${parsed.minor}.${nextPatch}`;
  }

  if (channel === 'minor') {
    return `${parsed.major}.${parsed.minor + 1}.0`;
  }

  throw new Error(`Unsupported release channel "${channel}". Expected "beta", "patch", or "minor".`);
}

export function validatePublishTag(version, tag) {
  const parsed = parseReleaseVersion(version);
  const isBeta = parsed.betaDate !== undefined;
  if (tag === 'beta' && !isBeta) {
    throw new Error(`Version "${version}" is a stable version and must be published with --tag latest, not --tag beta.`);
  }
  if (tag === 'latest' && isBeta) {
    throw new Error(`Version "${version}" is a beta prerelease and must be published with --tag beta, not --tag latest.`);
  }
  if (tag !== 'beta' && tag !== 'latest') {
    throw new Error(`Unsupported npm dist-tag "${tag}". Expected "beta" or "latest".`);
  }
  return { version, tag, isBeta };
}

function main() {
  const args = process.argv.slice(2);
  const channel = args.find(arg => !arg.startsWith('-'));
  const write = args.includes('--write');

  if (!channel || args.includes('--help') || args.includes('-h')) {
    process.stdout.write(
      'Usage: node scripts/release-version.mjs <beta|patch|minor> [--write]\n'
      + 'Computes (and with --write updates) apps/server/package.json version and prints the matching npm publish command.\n'
    );
    process.exit(channel ? 0 : 1);
  }

  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const pkgPath = resolve(root, 'apps/server/package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (pkg.name !== '@agent-dock/cli') {
    throw new Error(`Expected apps/server/package.json name to be "@agent-dock/cli", got "${pkg.name}".`);
  }

  const nextVersion = computeNextVersion(pkg.version, channel);
  const tag = channel === 'beta' ? 'beta' : 'latest';
  validatePublishTag(nextVersion, tag);

  if (write) {
    pkg.version = nextVersion;
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  }

  process.stdout.write(`${JSON.stringify({
    package: pkg.name,
    previousVersion: pkg.version,
    nextVersion,
    tag,
    written: write,
    publishCommand: `pnpm verify:release && (cd apps/server && npm publish --tag ${tag})`
  }, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
