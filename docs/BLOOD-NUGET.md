# Releasing WellTaut on NuGet

The `WellTaut` NuGet package follows the **SDK version, 0.0.1**. WellTaut 0.3.1 is the compatibility reference. The package supports .NET 10 (LTS) and .NET 11 (STS) applications and retains .NET 8 and 9 compatibility. It ships `net8.0` and `net9.0` assemblies. NuGet selects `net9.0` for both newer versions. See the [runtime verification table](../bindings/dotnet/README.md#supported-net-versions) for tested versions and platforms.

## Verify a candidate

The [SDK workflow](../.github/workflows/blood-native.yml) verifies relevant pull requests and pushes to `blood`. For a manual run use [the verification commands](BLOOD-RELEASE.md#verify-a-commit) and select `verify`, the default. Signing and publishing are separate, opt-in jobs.

| Runtime identifier | Build                                                     | Installed-package test              |
| ------------------ | --------------------------------------------------------- | ----------------------------------- |
| `linux-x64`        | Debian 12 on x64                                          | Ubuntu x64                          |
| `linux-arm64`      | Debian 12 on arm64                                        | Ubuntu arm64                        |
| `osx-x64`          | macOS 26, cross-compiled for macOS 15 on Intel            | Intel Mac                           |
| `osx-arm64`        | macOS 26, targeting macOS 15 on Apple silicon             | Apple silicon with .NET 8 NativeAOT |
| `win-x64`          | Windows x64 with Visual Studio and the Windows SDK        | Windows x64                         |
| `win-arm64`        | Windows x64 with the ARM64 MSVC libraries and Windows SDK | Windows on Arm                      |

These jobs test native library selection with the .NET 8 consumer. Linux x64 also runs the consumer on .NET 10 and 11. Separate framework-dependent checks on macOS arm64 verified .NET 10.0.16 and 11.0.1. To repeat those checks with the [consumer project](../conformance/NativeConsumer.csproj), set `-p:ConsumerTarget=net10.0` or `-p:ConsumerTarget=net11.0` and run the resulting application on the matching runtime.

The workflow pins the [Blood compiler](https://github.com/anomalyco/blood/releases/tag/v0.0.25) by SHA-256. To change toolchains, update `core/package.blood` and the checksums in [setup-blood-ci.py](../scripts/setup-blood-ci.py) together. Native builds run Blood checks and tests on each builder, then compile the selected target with a generic CPU. One Apple silicon runner builds both macOS libraries with a deployment target of 15.0. Separate Intel and Apple silicon runners test the installed package. Linux builds use glibc.

The packaging job requires exactly the six directories in the table. It checks the source fingerprint, CPU setting, runtime ID, shared library format, architecture, hash and common ABI header. It then packs once and verifies both assemblies, XML docs, MIT license, README, package version, tags, source URL, commit and native payloads. The output is the unsigned `nuget-unsigned` artifact.

Each consumer checks the package digest, restores with a fresh cache and a [source mapping](../conformance/NativeConsumer.nuget.config) that reserves `WellTaut` for the artifact, and publishes a self-contained test program. The job compares the selected native asset with the runtime file in the restored package. The [consumer](../conformance/NativeConsumer.cs) runs outside the checkout with JSON reflection disabled. It verifies the process runtime, automatic native loading, stateless calculations, independent document lifetimes, callbacks, transactions, previews, validation and state operations. A failed or skipped target blocks publication and optional signing.

## Reproduce packaging locally

A regular [SDK build](BLOOD.md#build-for-additional-native-runtimes) can include just the host and selected additional libraries. For the full release check, download the six native artifacts into `build/blood/matrix/<rid>/`. Each must contain `welltaut.native`, `welltaut.h` and `native.json` from the same source revision. Use a clean checkout of that revision, a .NET SDK with .NET 8 and 9 targeting support and fresh output directories.

```sh
python3 -B conformance/native-assets.py
python3 -B scripts/blood-native.py build/blood/matrix --matrix \
  --collect build/blood/release-native --nuget build/blood/release-nuget
```

The full matrix ignores `WT_NATIVE_ASSETS`. The packer normalizes ZIP metadata before signing. Never repack a signed artifact. A local SDK's `manifest.json` identifies its actual runtimes. A partial package is suitable for local testing and cannot enter the hosted signing job.

## Configure a release

Author signing is optional for `0.0.1`. NuGet.org applies its own repository signature on ingest, so most releases can use Trusted Publishing directly without a certificate or signing host.

1. Protect `blood` and require review for changes to the workflow and release scripts. Create the `blood-nuget` GitHub environment with deployment restricted to that branch and required reviewers. Verify the exact commit and the six consumer results before approval.
2. Configure [NuGet trusted publishing](https://learn.microsoft.com/en-us/nuget/nuget-org/trusted-publishing) for owner `Aliif-Software`, repository `welltaut`, workflow `blood-native.yml` and environment `blood-nuget`. Set repository variable `NUGET_USER` to the associated NuGet profile name. Confirm the package ID and version are available and the publisher has rights to them. Keep `BLOOD_NUGET_PUBLISH` unset until publication is intended.
3. Set `BLOOD_NUGET_PUBLISH=true` and select `publish-nuget` with the successful verification run ID and version. After approval, the publish job checks the package digest, exchanges GitHub OIDC for a short-lived NuGet key and pushes that exact package. A duplicate version fails. Clear the switch after release.

### Optional author signing

Enable author signing only when a consumer requires a `.signature.p7s` author signature on the `.nupkg` archive.

- `dotnet nuget sign` signs only the `.nupkg` container, not the inner `welltaut.native` binaries. If a consumer hits OS-level checks (Windows WDAC, AppLocker, SmartScreen or macOS Gatekeeper and notarization), sign those native binaries before packing. External tools such as `signtool` and `codesign` may expect conventional `.dll` or `.dylib` extensions instead of `.native`.
- A cloud signer such as Azure Artifact Signing can replace the self-hosted Windows host below.

To turn on author signing:

1. Create the `blood-signing` GitHub environment with deployment restricted to `blood` and required reviewers. Restrict a dedicated `blood-signing` runner group to the [selected workflow](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/manage-access) `aliif-software/welltaut/.github/workflows/blood-native.yml@refs/heads/blood`. Only include isolated Windows signing runners with the `windows` label, PowerShell 7 and .NET SDK 9 or newer. Keep the signing key inaccessible to pull requests and general build runners. The signing job downloads the verified artifact without checking out or executing project code.
2. Provide a trusted code-signing certificate to the signing account in `CurrentUser\My`. Its private key must be usable by that account without interactive prompts. Set repository variable `BLOOD_SIGNING_CERT_SHA256` to its 64 lowercase hexadecimal SHA-256 digits without separators. Set `BLOOD_TIMESTAMP_URL` to the RFC 3161 timestamp service URL in the signing environment. The [NuGet signing command](https://learn.microsoft.com/en-us/dotnet/core/tools/dotnet-nuget-sign) uses the fingerprint to select the certificate.
3. Run `sign` with the successful SDK verification ID and version. The selection job checks the commit, run, archive and package. The signing job checks the unsigned digest, signs and timestamps a copy, verifies the signer and uploads `nuget-signed`. It never requests a NuGet token. Download the package and inspect it before approving delivery.
4. When `BLOOD_SIGNING_CERT_SHA256` is set, `publish-nuget` switches to `--signed`, requires the successful **signing** run ID, and verifies the signature and certificate fingerprint with `dotnet nuget verify` before requesting an OIDC token.

Verification and local SDK assembly run without registry credentials. See [the SDK release guide](BLOOD-RELEASE.md) for the CLI commands and other destinations.
