# Signed Windows updates

The desktop app checks the latest GitHub release for `latest.json` once per day when enabled. **Settings → System** can run a manual check or turn automatic checks off. Installation requires an explicit click and paused playback. Synapse rechecks the requested version and verifies the installer using the updater public key in [the Tauri configuration](../src-tauri/tauri.conf.json). A missing feed or invalid signature leaves the installation in place.

## Prepare a release

1. Set a higher semantic version in the package manifests and Tauri configuration. Update the lockfiles and run the native and frontend tests.
2. Run `npm run release:windows` on x64 Windows. This builds the application, bundles NSIS, signs the installer, checks that its signature matches the public key, and writes the feed alongside the installer. To bundle a freshly built release binary again, use `npm run release:windows -- --bundle-only`.
3. Find the three files under `src-tauri/target/release/bundle/nsis/`. The release command does not publish anything. For a public rollout, the GitHub release must use the tag `v<version>` and include `SYNAPSE_<version>_x64-setup.exe`, its matching `.sig` and `latest.json`. The updater follows the latest stable release.

## Protect the signing identity

The original signing account has a Windows DPAPI-encrypted key in `%USERPROFILE%\.tauri\synapse-updater.key.dpapi`. The release script decrypts it in memory for the bundler. For a different signer environment use the [Tauri updater signing variables](https://v2.tauri.app/plugin/updater/) through protected release secrets. The private key and its password must stay out of source control, output logs, release assets and chat.

A copy of the DPAPI file alone is insufficient to migrate to a different Windows account. Maintain an independent encrypted backup of the signing identity before publishing the first update-enabled build. Losing the key requires a manual reinstall of a build that trusts a new public key.

The updater signature authenticates Synapse updates. Windows Authenticode signing is a separate release step.
