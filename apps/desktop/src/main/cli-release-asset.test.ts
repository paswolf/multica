// @vitest-environment node
import { describe, expect, it } from "vitest";

import { platformReleaseAssetName } from "./cli-release-asset";

describe("platformReleaseAssetName", () => {
  it.each([
    ["darwin", "x64", "multica-cli-1.2.3-paswolf.1-darwin-amd64.tar.gz"],
    ["darwin", "arm64", "multica-cli-1.2.3-paswolf.1-darwin-arm64.tar.gz"],
    ["linux", "x64", "multica-cli-1.2.3-paswolf.1-linux-amd64.tar.gz"],
    ["win32", "x64", "multica-cli-1.2.3-paswolf.1-windows-amd64.zip"],
  ] as const)("uses the exact release and target on %s/%s", (platform, arch, name) => {
    expect(platformReleaseAssetName("v1.2.3-paswolf.1", platform, arch)).toBe(name);
  });

  it("rejects unsupported platforms instead of selecting another binary", () => {
    expect(() => platformReleaseAssetName("v1.2.3-paswolf.1", "freebsd", "x64"))
      .toThrow(/unsupported platform/);
  });
});
