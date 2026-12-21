# CodeAtlas Desktop distribution

[Russian version](DISTRIBUTION.ru.md)

[Developer setup](../docs/development.md) · [Using Desktop](../docs/desktop.md) · [Third-party notices](../THIRD_PARTY_NOTICES.md)

| Platform | Runner | Installer |
| --- | --- | --- |
| Windows x64 | `windows-2025` | `CodeAtlas-windows-x64.exe` |
| macOS Apple Silicon | `macos-15` | `CodeAtlas-macos-arm64.dmg` |

Build on the target platform with native Node.js 24, stable Rust and the SDK in [global.json](../global.json). Windows needs Visual Studio Build Tools with the C++ desktop workload, Windows SDK and WebView2. macOS needs Xcode command line tools. Both installers include the self-contained .NET backend. Users need Git for local repositories.

## Local build

From the repository root run the following commands.

```sh
npm ci
npm run desktop:build
```

Find installers in `desktop/target/release/bundle/nsis/` on Windows or `desktop/target/release/bundle/dmg/` on macOS. To stage without bundling, run `npm run desktop:prepare`. Then run `node tests/distribution.mjs desktop/backend` and `node tests/desktop.mjs desktop/backend/CodeAtlas.exe` (omit `.exe` on macOS). Run `npm run desktop:bundle` to package the staged directory.

## Choosing a workflow

- [CodeAtlas checks](../.github/workflows/checks.yml) runs on PRs and pushes to main. It has read-only repository permissions and no release signing step.
- [Verify local distribution](../.github/workflows/distribution-check.yml) runs manually on main. It extracts committed sources without Git history and tests both target platforms. It installs the Windows package silently or copies the Mac app from a mounted disk image. It checks the packaged notices and exercises the installed backend, including recovery. It uses no release signing credentials, uploads no installers and creates no release. It does not exercise the native UI or a signed upgrade.
- [CodeAtlas Desktop](../.github/workflows/desktop.yml) is for maintainers in the upstream repository. A manual run on main produces downloadable artifacts with checksums. A matching version tag in main history creates a draft. Artifacts and drafts have different access and retention rules.

For a shorter manual check, enable `source_only` in **Verify local distribution**. Both platforms verify the ZIP checksum, run the sample, test the extracted sources and check staged backend notices. The installer steps are skipped.

## Preparing a release

In the upstream repository, only the owner can push directly to `main` and create `v*` tags. Other contributors use a pull request with one approval and resolved conversations. New commits dismiss earlier approvals. Separate rules block deletion and force pushes to `main`, and block updates and deletion of existing release tags for everyone, including the owner.

If a build fails, rerun it at the same tag. If the source needs a fix, publish a new version with a new tag.

1. Update `desktop/tauri.conf.json` and `desktop/Cargo.toml` together. After staging, run `cargo check --manifest-path desktop/Cargo.toml` and include the updated lockfile. Review tests and package notices.
2. Only for an approved release, tag the reviewed main commit with `v` and the exact application version. Inspect the resulting draft. An existing release with the same tag is never overwritten.
3. Verify checksums and platform signatures, sign updater assets separately and attach the signatures. Review release notes and assets before manually publishing.

### Platform signatures

Without platform signing credentials the Windows installer is unsigned and the Mac build uses an ad hoc signature. These builds can trigger OS warnings.

- Windows signing uses `WINDOWS_PFX_BASE64` and `WINDOWS_PFX_PASSWORD` in Actions secrets. `WINDOWS_TIMESTAMP_URL` optionally selects the RFC 3161 timestamp server. The workflow checks the installer signature.
- Developer ID signing and notarization use `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_API_ISSUER`, `APPLE_API_KEY` and `APPLE_API_KEY_P8_BASE64`. The workflow signs native .NET files before packaging and grants JIT entitlements specifically to the backend executable. Tauri signs and submits the application for notarization.

### Updater signatures

The desktop updater uses the latest published stable release. The updater signature is separate from the platform signature and checksum.

1. Download the verified draft's Windows installer, `CodeAtlas-macos-arm64.app.tar.gz` and both corresponding `.sha256` files. Match the tag, binaries and release checkout versions. The DMG is for manual installation.
2. On the designated signing machine, after `npm ci`, run `./desktop/sign-release.ps1 -Directory <release-folder>` in PowerShell 7. The script checks the hashes and invokes the Tauri signer with the application version. Attach the two matching `.sig` files to the draft.
3. The public key lives in `desktop/tauri.conf.json`. Keep the user's DPAPI-protected signing material outside source control, logs and build artifacts.

## Verify a download

Download the installer and corresponding checksum from the same trusted release. Private releases require an authorized GitHub account. In the download directory on Windows run the following PowerShell commands.

```powershell
$file = 'CodeAtlas-windows-x64.exe'
$expected = ((Get-Content -LiteralPath "$file.sha256" -Raw) -split '\s+', 2)[0]
if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) {
  throw 'Checksum mismatch'
}
```

On macOS use the matching checksum file.

```sh
shasum -a 256 -c CodeAtlas-macos-arm64.dmg.sha256
```

Run the verified Windows installer or open the DMG and drag CodeAtlas into Applications. See [Desktop settings](../docs/desktop.md) for in-app updates.
