export function platformReleaseAssetName(
  tag: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const osMap: Record<string, string> = {
    darwin: "darwin",
    linux: "linux",
    win32: "windows",
  };
  const archMap: Record<string, string> = {
    x64: "amd64",
    arm64: "arm64",
  };
  const os = osMap[platform];
  const mappedArch = archMap[arch];
  if (!os || !mappedArch) {
    throw new Error(
      `unsupported platform for CLI auto-install: ${platform}/${arch}`,
    );
  }
  const ext = platform === "win32" ? "zip" : "tar.gz";
  return `multica-cli-${tag.replace(/^v/, "")}-${os}-${mappedArch}.${ext}`;
}
