import { beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("@platform/neutralino", () => ({
  stats: vi.fn(),
  fileOrDirExists: vi.fn(),
  resolve: (p: string) => p,
  removeFileIfExists: vi.fn(),
  writeFile: vi.fn(),
}));
vi.mock("@runtime/command-runner", () => ({ exec: vi.fn() }));
vi.mock("@runtime/storage", () => ({
  getKey: vi.fn(),
  setKey: vi.fn(),
  getKeyOrDefault: vi.fn(),
}));
vi.mock("@logging/logger", () => ({ warn: vi.fn() }));
vi.mock("@wine/wine", () => ({
  ensureActiveWineCompatLink: vi.fn(),
  getWineInstallDir: (id: string) => `/wines/${id}`,
  isWineDistroInstalled: vi.fn(),
}));
vi.mock("@wine/system-wine", () => ({
  GPTK_WINE_ID: "gptk3-system",
  readCustomWineEntries: vi.fn(),
  findConfiguredWine: vi.fn(),
  getCustomWineId: (root: string) => root,
  registerSystemWineRoot: (_id: string, root: string) => root,
}));
vi.mock("@runtime", () => ({
  exec: vi.fn(),
  forceMove: vi.fn(),
  mkdirp: vi.fn(),
  rmrf_dangerously: vi.fn(),
  formatDownloadSpeed: (n: number) => `${n} B/s`,
  humanFileSize: (n: number) => `${n} B`,
}));
vi.mock("@platform/neutralino/path", () => ({ resolve: (p: string) => p }));
vi.mock("@aria2", () => ({ Aria2: class {} }));

import { RECOMMENDED_WINE_DISTRO_ID, YAAGL_BUILTIN_WINE } from "@wine/distro";
import { getDXMTArchitecture } from "@wine/runtime-resources";

const RESOURCE_SOURCE = readFileSync(
  new URL("../../src/wine/runtime-resources.ts", import.meta.url),
  "utf8"
);

function constant(name: string, pattern: string): string {
  const match = new RegExp(`const ${name} =\\s*(?:\\n\\s*)?"${pattern}"`).exec(
    RESOURCE_SOURCE
  );
  if (!match) {
    throw new Error(`could not read ${name} from runtime-resources.ts`);
  }
  return match[1];
}

const DXMT_VERSION = constant("CURRENT_DXMT_VERSION", '([^"]+)');
const DXMT_BUILD = constant("DXMT_BUILD", '([^"]+)');
const DXMT_REPOSITORY = constant("DXMT_RELEASE_REPOSITORY", '([^"]+)');
const DXMT_CHECKSUM = constant("DXMT_CHECKSUM", "sha-256=([0-9a-f]+)");

const LEGACY_REPOSITORY = "yaagl/anime-game-wine";
const LEGACY_VERSION = "654f547";
const LEGACY_BUILD = "654f547ffab4e0c395ee368aad52bb4586b04576";

const WINDOWS_FILES = [
  "d3d10core.dll",
  "d3d11.dll",
  "dxgi.dll",
  "nvapi64.dll",
  "nvngx.dll",
  "winemetal.dll",
];
const X86_FILES = ["d3d10core.dll", "d3d11.dll", "dxgi.dll", "winemetal.dll"];

const PE_MACHINE_X86_64 = 0x8664;
const PE_MACHINE_ARM64 = 0xaa64;
const MACHO_MAGIC_64_LE = 0xfeedfacf;
const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_ARM64 = 0x0100000c;

const dxmtWines = YAAGL_BUILTIN_WINE.filter(
  wine => wine.attributes.renderBackend === "dxmt"
);

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function peMachine(buffer: Buffer): number {
  return buffer.readUInt16LE(buffer.readUInt32LE(0x3c) + 4);
}

function machoCpuType(buffer: Buffer): number {
  expect(buffer.readUInt32LE(0), "winemetal.so must be a 64-bit Mach-O").toBe(
    MACHO_MAGIC_64_LE
  );
  return buffer.readUInt32LE(4);
}

async function download(target: string, url: string) {
  const response = await fetch(url, { redirect: "follow" });
  expect(response.ok, `${url} returned ${response.status}`).toBe(true);
  await writeFile(target, Buffer.from(await response.arrayBuffer()));
}

describe("built-in DXMT Wine selection", () => {
  it("enumerates the Crossover and older x86_64 builds", () => {
    expect(dxmtWines.length).toBeGreaterThanOrEqual(5);
    const ids = dxmtWines.map(wine => wine.id);
    expect(RECOMMENDED_WINE_DISTRO_ID).toBe(
      "11.0-1-crossover-signed-experimental"
    );
    expect(ids).toEqual(
      expect.arrayContaining([
        RECOMMENDED_WINE_DISTRO_ID,
        "11.0-dxmt-signed-with-patches",
        "11.8-dxmt-signed-experimental",
        "11.4-dxmt-signed",
        "11.0-dxmt-signed",
        "9.9-dxmt",
      ])
    );
  });

  it("maps every DXMT build to the runtime pair its Wine can load", () => {
    for (const wine of dxmtWines) {
      const architecture = wine.attributes.architecture;
      expect(
        architecture === "x86_64" || architecture === "arm64",
        `${wine.id} must declare a host architecture`
      ).toBe(true);
      expect(getDXMTArchitecture(wine), wine.id).toBe(
        architecture === "arm64" ? "aarch64" : "x86_64"
      );
    }
  });

  it("keeps the Crossover build on the x86_64 pair", () => {
    const crossover = dxmtWines.find(
      wine => wine.id === RECOMMENDED_WINE_DISTRO_ID
    );
    expect(crossover).toBeDefined();
    expect(getDXMTArchitecture(crossover)).toBe("x86_64");
    expect(crossover?.attributes.supportsD3d12).not.toBe(true);
  });
});

describe("published DXMT archive served to legacy Wine", () => {
  const workdir = join(tmpdir(), "dxmt-legacy-wine");
  const zipName = `dxmt-${DXMT_BUILD}.zip`;
  const tarName = `dxmt-${DXMT_BUILD}.tar.gz`;
  const extracted = new Map<string, Buffer[]>();

  beforeAll(async () => {
    await mkdir(workdir, { recursive: true });
    await download(
      join(workdir, zipName),
      `https://github.com/${DXMT_REPOSITORY}/releases/download/dxmt-${DXMT_VERSION}/${zipName}`
    );
  }, 900_000);

  it("serves the archive the launcher pins by checksum", async () => {
    const info = await stat(join(workdir, zipName));
    expect(info.size).toBeGreaterThan(20 * 1024 * 1024);
    expect(sha256(await readFile(join(workdir, zipName)))).toBe(DXMT_CHECKSUM);
  }, 900_000);

  it("carries complete x86_64 and aarch64 runtime pairs", async () => {
    execFileSync("unzip", [
      "-oq",
      join(workdir, zipName),
      tarName,
      "-d",
      workdir,
    ]);
    const tar = join(workdir, tarName);
    for (const pair of [
      "x86_64-windows",
      "x86_64-unix",
      "aarch64-windows",
      "aarch64-unix",
    ]) {
      execFileSync("tar", ["-xf", tar, "-C", workdir, `${DXMT_BUILD}/${pair}`]);
    }

    for (const arch of ["x86_64", "aarch64"] as const) {
      const windows = join(workdir, DXMT_BUILD, `${arch}-windows`);
      const unix = join(workdir, DXMT_BUILD, `${arch}-unix`);
      const files: Buffer[] = [];
      for (const file of WINDOWS_FILES) {
        const path = join(windows, file);
        const info = await stat(path).catch(() => null);
        expect(info?.isFile(), `${arch}-windows/${file} must exist`).toBe(true);
        expect(
          info?.size ?? 0,
          `${arch}-windows/${file} must be non-empty`
        ).toBeGreaterThan(0);
        const buffer = await readFile(path);
        expect(
          peMachine(buffer),
          `${arch}-windows/${file} must be a ${arch} PE image`
        ).toBe(arch === "x86_64" ? PE_MACHINE_X86_64 : PE_MACHINE_ARM64);
        files.push(buffer);
      }
      const so = await readFile(join(unix, "winemetal.so"));
      expect(
        machoCpuType(so),
        `${arch}-unix/winemetal.so must target ${arch}`
      ).toBe(arch === "x86_64" ? CPU_TYPE_X86_64 : CPU_TYPE_ARM64);
      files.push(so);
      extracted.set(arch, files);
    }
  }, 900_000);

  it("hands x86_64 Wine the same binaries as the previous DXMT build", async () => {
    const legacyZip = `dxmt-${LEGACY_BUILD}.zip`;
    const legacyTar = `dxmt-${LEGACY_BUILD}.tar.gz`;
    const legacyDir = join(workdir, "legacy");
    await mkdir(legacyDir, { recursive: true });
    await download(
      join(workdir, legacyZip),
      `https://github.com/${LEGACY_REPOSITORY}/releases/download/dxmt-${LEGACY_VERSION}/${legacyZip}`
    );
    execFileSync("unzip", [
      "-oq",
      join(workdir, legacyZip),
      legacyTar,
      "-d",
      legacyDir,
    ]);
    const legacyTarPath = join(legacyDir, legacyTar);
    const legacyRoot = LEGACY_BUILD;
    for (const pair of ["x86_64-windows", "x86_64-unix", "i386-windows"]) {
      execFileSync("tar", [
        "-xf",
        legacyTarPath,
        "-C",
        legacyDir,
        `${legacyRoot}/${pair}`,
      ]);
    }

    const legacyX86 = [
      ...WINDOWS_FILES.map(file =>
        readFileSync(join(legacyDir, legacyRoot, "x86_64-windows", file))
      ),
      readFileSync(join(legacyDir, legacyRoot, "x86_64-unix", "winemetal.so")),
    ];
    const current = extracted.get("x86_64");
    expect(current, "x86_64 pair must be extracted first").toBeDefined();
    current?.forEach((buffer, index) => {
      expect(
        sha256(buffer),
        `x86_64 file #${index} drifted from DXMT ${LEGACY_VERSION}`
      ).toBe(sha256(legacyX86[index]));
    });
    execFileSync("tar", [
      "-xf",
      join(workdir, tarName),
      "-C",
      workdir,
      `${DXMT_BUILD}/i386-windows`,
    ]);
    for (const file of X86_FILES) {
      expect(
        sha256(readFileSync(join(workdir, DXMT_BUILD, "i386-windows", file))),
        `i386-windows/${file} drifted from DXMT ${LEGACY_VERSION}`
      ).toBe(
        sha256(readFileSync(join(legacyDir, legacyRoot, "i386-windows", file)))
      );
    }
  }, 900_000);
});
