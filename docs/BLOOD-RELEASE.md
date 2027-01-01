# Releasing the WellTaut SDK

The [SDK workflow](../.github/workflows/blood-native.yml) builds and tests packages on `main`. Each destination requires a separate manual release.

Use [the SDK version](../core/package.blood) (`0.0.2`), `sdk-v0.0.2` on GitHub and `blood` on npm. Reserve `v*` tags for the existing npm workflow.

## Verify a commit

Check out the current tip of `main`. `blood-native.yml` must pass for that commit, and `ci.yml` must pass for that commit or an ancestor commit when no `ci.yml` paths changed since then.

```sh
export GH_REPO=Aliif-Software/welltaut
gh run list --branch main --event push --commit "$(git rev-parse HEAD)"
```

If the push only ran `ci.yml`, start SDK verification manually.

```sh
gh workflow run blood-native.yml --ref main -f delivery=verify
```

Set `RUN_ID` to the numeric ID of the **SDK verification** run. Use `inspect` to check the commit, CI results, artifact digest, file hashes, six runtimes and package metadata without registry credentials.

```sh
VERSION=0.0.2
gh run watch "$RUN_ID" --exit-status &&
  gh workflow run blood-native.yml --ref main \
    -f delivery=inspect -f run_id="$RUN_ID" -f version="$VERSION"
```

To run the same checks locally and save the archive and checksum, choose a new output directory.

```sh
python3 -B scripts/blood_release.py --run "$RUN_ID" --version "$VERSION" \
  --output "build/review-$RUN_ID"
```

The `sdk-candidate` archive contains the Linux x64 library at `sdk/welltaut.native`, five other builds under `sdk/native/` and the tested unsigned NuGet package. NuGet Trusted Publishing can upload that package directly, or you can run the optional author-signing step first.

## Configure destinations

Restrict each [GitHub environment](https://github.com/Aliif-Software/welltaut/settings/environments) to the `main` branch and require a release reviewer. Check the commit, job results and digests on the selection job before approving. Keep the repository upload switches unset between releases.

| Operation       | GitHub environment | Source run           | Repository switch              |
| --------------- | ------------------ | -------------------- | ------------------------------ |
| `stage-npm`     | `blood-npm`        | Verification         | `BLOOD_NPM_STAGE`              |
| `publish-pypi`  | `blood-pypi`       | Verification         | `BLOOD_PYPI_PUBLISH`           |
| `sign`          | `blood-signing`    | Verification         | Optional; needs a signing host |
| `publish-nuget` | `blood-nuget`      | Verification or Sign | `BLOOD_NUGET_PUBLISH`          |
| `draft`         | `blood-release`    | Verification         | Creates a GitHub draft only    |

All three registry policies use owner `Aliif-Software`, repository `welltaut` and workflow filename `blood-native.yml`. Use the exact environment from the table. Only the registry upload jobs request OIDC tokens. The workflow needs no stored registry tokens.

### npm

Sign in to an npm account with package write access and two-factor authentication. Check each package with [npm trust](https://docs.npmjs.com/cli/v11/commands/npm-trust/). Run these commands close to release. A new [trusted publisher](https://docs.npmjs.com/trusted-publishers/) expires if its first successful publication misses the two-day activation window.

```sh
npm whoami
for package in @welltaut/core @welltaut/json-schema @welltaut/react @welltaut/angular welltaut; do
  npm trust list "$package"
  npm trust github "$package" --repo Aliif-Software/welltaut \
    --file blood-native.yml --env blood-npm --allow-stage-publish --dry-run
done
```

Check that the only requested permission is `createStagedPackage`. For each missing entry, repeat the `npm trust github` command without `--dry-run` and complete the account check. Preserve the `release.yml` publisher. If the CLI offers to replace it, cancel and add the SDK entry alongside it in the package's trusted publishing settings.

### PyPI

For the first wheel, add a [pending publisher](https://pypi.org/manage/account/publishing/) for `welltaut` with environment `blood-pypi`. A [pending entry](https://docs.pypi.org/trusted-publishers/creating-a-project-through-oidc/) does not reserve the name. Recheck the project and version before approving. Only the tested wheel goes to PyPI.

### NuGet

Follow [the NuGet release guide](BLOOD-NUGET.md#configure-a-release). Author signing is optional for `0.0.2` because NuGet.org applies its own repository signature on ingest. With `BLOOD_SIGNING_CERT_SHA256` unset, `publish-nuget` takes the verification run ID and uploads the tested package from `sdk-candidate`. When `BLOOD_SIGNING_CERT_SHA256` is set, run `delivery=sign` first on a dedicated Windows runner (or a cloud signer such as Azure Artifact Signing), then pass the signing run ID to `publish-nuget`. Note that `dotnet nuget sign` signs only the `.nupkg` archive, not the inner native binaries.

## Deliver one destination at a time

After `inspect` passes, keep `RUN_ID` set to the verification run. Enable one registry at a time and delete its switch when the job finishes.

```sh
gh variable set BLOOD_NPM_STAGE --body true
gh workflow run blood-native.yml --ref main \
  -f delivery=stage-npm -f run_id="$RUN_ID" -f version="$VERSION"
```

When the staging run finishes, run `gh variable delete BLOOD_NPM_STAGE`. Review the [staged packages on npm](https://docs.npmjs.com/staged-publishing/) with 2FA. Approve Core first or all five together. Check each package's integrity and confirm that `blood` points to the SDK version and `latest` still points to the stable line.

For PyPI, use `BLOOD_PYPI_PUBLISH` and `delivery=publish-pypi` with the same verification ID. This operation makes the wheel public. Check the project, version and wheel hash on PyPI after upload.

For NuGet, enable `BLOOD_NUGET_PUBLISH` and dispatch `delivery=publish-nuget` with the verification ID (or, if `BLOOD_SIGNING_CERT_SHA256` is set, run `delivery=sign` with the verification ID first and pass the **signing** run ID to `publish-nuget`). Wait for NuGet validation before announcing the version. Clear `BLOOD_NUGET_PUBLISH` when finished.

To prepare the GitHub release, dispatch `delivery=draft` with the verification ID. It attaches the SDK archive and checksum file to a draft prerelease. Verify the tag, target commit, notes, attachments and installed packages before publishing the draft separately.

## If a step fails

- If a runner fails before the build starts, retry the failed jobs with `gh run rerun "$RUN_ID" --failed`.
- An expired artifact, different commit or missing package requires a fresh verification run. Compare the new digests with any files already distributed.
- For partial npm staging, inspect pending approvals before retrying. The staging helper accepts an already public version only when the tarball integrity matches.
- For a name collision, changed bytes or a duplicate upload, stop and reconcile the registry record. Never overwrite an existing version or publish a second build under the same version.
