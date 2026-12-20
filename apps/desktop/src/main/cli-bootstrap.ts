import { app, net } from "electron";
import { execFile } from "child_process";
import { createHash, verify } from "crypto";
import { createReadStream, createWriteStream, existsSync } from "fs";
import { chmod, mkdir, mkdtemp, rename, rm } from "fs/promises";
import { join, dirname } from "path";
import { pipeline } from "stream/promises";
import { tmpdir } from "os";
import { Readable } from "stream";

import releaseSigningKey from "../../../../server/internal/cli/paswolf-release.pem?raw";
import { platformReleaseAssetName } from "./cli-release-asset";

// Desktop prefers the bundled `multica` CLI shipped inside the app for
// same-repo builds, but it can also repair or bootstrap a managed copy in
// userData on first launch when the bundled binary is missing or unusable.

const RELEASE_REPO = "paswolf/multica";

function binaryName(): string {
  return process.platform === "win32" ? "multica.exe" : "multica";
}

export function managedCliPath(): string {
  return join(app.getPath("userData"), "bin", binaryName());
}

function run(cmd: string, args: string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd }, (err) => (err ? reject(err) : resolve()));
  });
}

async function downloadToFile(url: string, dest: string): Promise<void> {
  const res = await net.fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) {
    throw new Error(`download failed: ${res.status} ${res.statusText}`);
  }
  await mkdir(dirname(dest), { recursive: true });
  // Electron's net.fetch returns a web ReadableStream; adapt to a Node stream for pipeline.
  const nodeStream = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
  await pipeline(nodeStream, createWriteStream(dest));
}

async function fetchReleaseAsset(url: string): Promise<Buffer> {
  const res = await net.fetch(url);
  if (!res.ok) {
    throw new Error(`download failed: ${res.status} ${res.statusText}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function latestReleaseTag(): Promise<string> {
  const res = await net.fetch(`https://api.github.com/repos/${RELEASE_REPO}/releases/latest`);
  if (!res.ok) {
    throw new Error(`release lookup failed: ${res.status} ${res.statusText}`);
  }
  const release = await res.json();
  if (typeof release?.tag_name !== "string" || !/^v\d+\.\d+\.\d+-paswolf\.\d+$/.test(release.tag_name)) {
    throw new Error("invalid fork release tag");
  }
  return release.tag_name;
}

async function fetchChecksum(base: string, assetName: string): Promise<string> {
  const [manifest, signature] = await Promise.all([
    fetchReleaseAsset(`${base}/checksums.txt`),
    fetchReleaseAsset(`${base}/checksums.txt.sig`),
  ]);
  if (!verify("sha256", manifest, releaseSigningKey, signature)) {
    throw new Error("release checksum signature verification failed");
  }
  for (const line of manifest.toString("utf8").split("\n")) {
    const match = line.trim().match(/^([a-fA-F0-9]{64})\s+(\S+)$/);
    if (match?.[2] === assetName) return match[1].toLowerCase();
  }
  throw new Error(`no checksum for ${assetName} in checksums.txt`);
}

async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function verifyChecksum(
  archivePath: string,
  assetName: string,
  expected: string,
): Promise<void> {
  const actual = await sha256OfFile(archivePath);
  if (actual.toLowerCase() !== expected) {
    throw new Error(
      `checksum mismatch for ${assetName}: expected ${expected}, got ${actual}`,
    );
  }
}

async function extractArchive(archive: string, dest: string): Promise<void> {
  await mkdir(dest, { recursive: true });
  // Modern OSes all ship a `tar` that auto-detects tar.gz and zip:
  // - macOS/Linux: GNU tar or bsdtar
  // - Windows 10+: bsdtar is bundled as `tar.exe` since build 17063
  await run("tar", ["-xf", archive, "-C", dest]);
}

async function installFresh(): Promise<string> {
  const target = managedCliPath();
  const tag = await latestReleaseTag();
  const base = `https://github.com/${RELEASE_REPO}/releases/download/${tag}`;
  const assetName = platformReleaseAssetName(tag);
  const expectedChecksum = await fetchChecksum(base, assetName);
  const url = `${base}/${assetName}`;

  const workDir = await mkdtemp(join(tmpdir(), "multica-cli-"));

  try {
    const archivePath = join(workDir, assetName);
    console.log(`[cli-bootstrap] downloading ${url}`);
    await downloadToFile(url, archivePath);

    console.log(`[cli-bootstrap] verifying ${assetName} against checksums.txt`);
    await verifyChecksum(archivePath, assetName, expectedChecksum);

    console.log(`[cli-bootstrap] extracting ${assetName}`);
    await extractArchive(archivePath, workDir);

    const extractedBin = join(workDir, binaryName());
    if (!existsSync(extractedBin)) {
      throw new Error(
        `archive ${assetName} did not contain ${binaryName()} at its root`,
      );
    }

    await mkdir(dirname(target), { recursive: true });
    await rm(target, { force: true }).catch(() => {});
    await rename(extractedBin, target);
    await chmod(target, 0o755);

    // macOS: ad-hoc sign so spawning the child never hits a gatekeeper quirk.
    // Non-fatal: unsigned binaries still execute when the parent app is trusted.
    if (process.platform === "darwin") {
      await run("codesign", ["-s", "-", "--force", target]).catch((err) => {
        console.warn("[cli-bootstrap] ad-hoc codesign failed:", err);
      });
    }

    console.log(`[cli-bootstrap] installed CLI at ${target}`);
    return target;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Returns the path to a usable `multica` binary. If one is already present at
 * the managed userData location, returns it immediately. Otherwise downloads
 * the latest release asset for the current platform and installs it.
 */
export async function ensureManagedCli(
  options: { forceInstall?: boolean } = {},
): Promise<string> {
  const target = managedCliPath();
  if (existsSync(target) && !options.forceInstall) return target;
  return installFresh();
}
