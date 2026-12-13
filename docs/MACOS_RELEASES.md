# macOS builds

The Mac app is built on a GitHub-hosted Mac by [the macOS workflow](../.github/workflows/macos.yml). It produces one universal download that runs natively on Apple Silicon and Intel Macs with macOS 13 or later. Nobody needs a Mac to make a release.

## Build and publish

1. Push to the `macos` branch, or run the workflow by hand. Either way it type-checks the Rust code, runs the frontend and native tests, builds the universal app and DMG, launches the app for 20 seconds as a smoke test and uploads everything as workflow artifacts. The `smoke-test` artifact has a screenshot and the app log.
2. To attach the files to a release, create the GitHub release yourself first (for example `v0.1.0`), then run:

   ```sh
   gh workflow run macos.yml --ref master -f release_tag=v0.1.0 -f publish=true
   ```

   This uploads `SYNAPSE_<version>_universal.dmg`, `SYNAPSE_<version>_macos_universal.app.zip` and a SHA-256 list to that release, replacing files of the same name. It never creates a release or changes which one is latest.

## Ad-hoc signing

The app is signed with an ad-hoc identity (`signingIdentity: "-"` in [the macOS configuration](../src-tauri/tauri.macos.conf.json)). Apple Silicon refuses to run unsigned code at all, so this signature is required, but it does not identify a developer and the app is not notarized. Gatekeeper therefore blocks the first launch of a downloaded copy. On macOS 15 and later, open **System Settings → Privacy & Security** and choose **Open Anyway**, or run `xattr -dr com.apple.quarantine /Applications/SYNAPSE.app`. Right-click → Open no longer bypasses the check.

The ad-hoc signature changes with every build, so macOS may ask again for folder access or keychain access after an update.

## Developer ID signing and notarization

A properly signed build needs a paid Apple Developer account and a **Developer ID Application** certificate. Tauri's bundler signs and notarizes when these are set as protected repository secrets and passed to the build step:

- `APPLE_CERTIFICATE` (the exported `.p12`, base64) and `APPLE_CERTIFICATE_PASSWORD`
- `APPLE_SIGNING_IDENTITY` (for example `Developer ID Application: Name (TEAMID)`), which replaces `"-"` in the configuration
- for notarization, either `APPLE_API_ISSUER`, `APPLE_API_KEY` and `APPLE_API_KEY_PATH` (App Store Connect API key), or `APPLE_ID`, `APPLE_PASSWORD` (an app-specific password) and `APPLE_TEAM_ID`

Turn `hardenedRuntime` back on for a notarized build; notarization requires it. See [Tauri's macOS signing guide](https://v2.tauri.app/distribute/sign/macos/).

## Updates on macOS

Mac builds do not update themselves yet. The updater signing key stays on the owner's Windows machine and must not be given to CI. To add Mac updates later:

1. Build with `bundle.createUpdaterArtifacts` enabled and the updater key available to the bundler. This produces `SYNAPSE.app.tar.gz` and its `.sig`. Either sign on CI through protected secrets (`TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`), or download the CI tarball and sign it on the Windows machine with `npx tauri signer sign`.
2. Upload the tarball to the release and add `darwin-aarch64` and `darwin-x86_64` entries to `latest.json` next to `windows-x86_64`. Both entries can point at the same universal tarball and signature.
3. Updating an ad-hoc signed app replaces its signature, so macOS treats each update as a new app for privacy permissions. A Developer ID build avoids this.
