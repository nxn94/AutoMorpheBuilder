# Set up AutoMorpheBuilder on GitHub

Follow this guide if you want to build and sign your own patched Android apps. If you only want to install an existing build, start with [Releases & Obtainium](README.md#releases--obtainium) instead. You don't need a fork or a signing key just to download an APK.

## What you need

- A GitHub account and a web browser. Most of the setup happens on GitHub.
- A Windows, macOS, or Linux computer with a **Java Development Kit (JDK)**. You only need it for `keytool`, the program that makes the signing key. GitHub runs the builds, so you don't need to install Git, Android Studio, or the Android SDK on your computer.
- A password manager or another secure place to store a strong password, plus somewhere safe to back up the signing key file.

## 1. Make your own copy on GitHub

1. Sign in and open [AutoMorpheBuilder on GitHub](https://github.com/nxn94/AutoMorpheBuilder).
2. Click **Fork** near the top right. A fork is a copy of the project under your account, with its own settings, build runs, and releases.
3. Choose your account as the owner. Leave **Copy the `main` branch only** checked if GitHub offers it, then click **Create fork**.
4. Check that the page now says `YOUR-USERNAME/AutoMorpheBuilder`, not `nxn94/AutoMorpheBuilder`. Make all the changes below in **your fork**.
5. Open **Actions**. If GitHub shows a button like **I understand my workflows, go ahead and enable them**, click it. A workflow is a set of steps GitHub runs for you.

> A fork of this public project is public. APKs published to its **Releases** page can be downloaded by other people. Review the [legal and security notice](README.md) before publishing. Your signing file and passwords must never be added to the repository files.

## 2. Install Java and check for `keytool`

1. Open the [Eclipse Temurin downloads page](https://adoptium.net/temurin/releases/) and select Java **21 (LTS)**. Choose **JDK**, not JRE, then pick the installer for your computer:

   - **Windows:** Use the `.msi` installer. Check **Settings → System → About → System type** if you're unsure whether to choose `x64` or ARM64 (`aarch64`).
   - **macOS:** Use the `.pkg` installer. Check **Apple menu → About This Mac**: Apple M-series chips use ARM64 (`aarch64`); Intel Macs use `x64`.
   - **Linux:** Follow the [Adoptium installation instructions](https://adoptium.net/installation/) for your distribution.
2. Install it. On Windows, if the installer offers **Add to PATH**, enable it so PowerShell can find `keytool`.
3. Open a new command window: search for **PowerShell** in the Windows Start menu, or open **Terminal** on macOS or Linux. Type the command below and press Enter:

   ```text
   keytool -help
   ```

   A list of commands means you're ready. If you see “command not found” or “not recognized,” check that you installed the JDK, then close and reopen the command window. On Windows, check the installer's PATH option again. You can skip the installation if you already have a JDK and this command works.

## 3. Create and back up your signing keystore

Android checks an app's signature when you install an update. A **keystore** is a password-protected file holding the private key used to sign your APKs. Use the same key for future builds. If you already have a keystore for the apps you're updating, **reuse it instead of creating a new one** and skip to step 4. A different key usually means Android won't install the update over the old app. See [the signing reference](docs/architecture.md#signing-model) if your existing file is a different format.

1. Create a folder outside the project and open it in your command window. Run only the commands for your system, one line at a time:

   **Windows (PowerShell)**

   ```powershell
   New-Item -ItemType Directory -Force "$HOME\morphe-signing"
   Set-Location "$HOME\morphe-signing"
   ```

   **macOS or Linux (Terminal)**

   ```bash
   mkdir -p "$HOME/morphe-signing"
   cd "$HOME/morphe-signing"
   ```

2. Paste this as **one line**, then press Enter. It works in both PowerShell and Terminal:

   ```text
   keytool -genkeypair -storetype PKCS12 -keystore morphe.p12 -alias morphe -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=AutoMorpheBuilder"
   ```

3. At **Enter keystore password**, type a strong password and press Enter. Nothing appears while you type; that's normal. Type the same password again when asked. Save it in your password manager. This command creates one key, named `morphe`, and doesn't require a separate password for the key.
4. To check the file, run the command below and enter your password. Look for `morphe` and `PrivateKeyEntry` in the output:

   ```text
   keytool -list -keystore morphe.p12
   ```

5. Back up `morphe.p12` from the `morphe-signing` folder in your home directory. Keep an encrypted backup and keep the password somewhere you can recover it. Don't upload the file to GitHub or share it in a message. If you lose the file or forget the password, GitHub won't show you your saved secret values so you can recover them.

## 4. Add the signing key to GitHub

GitHub's secret form takes text, not files. **Base64** turns the file into a line of text that GitHub can store and the workflow can turn back into a file. It isn't encryption. Treat the encoded text like the keystore itself, and don't use an online converter.

1. In your fork, open **Settings → Environments → New environment**. Enter `signing` and click **Configure environment**. If `signing` already exists, open it instead. Only the job that signs and publishes APKs uses this environment. If you add deployment branch restrictions, allow the branch you plan to build from (normally `main`).
2. Under **Environment secrets**, click **Add environment secret**. Set **Name** to `KEYSTORE_PASSWORD`, paste your keystore password into **Secret**, and save it.
3. In your command window, run **one** of these commands to copy the keystore as text. If you created the example key, stay in the `morphe-signing` folder. If you're reusing a key, replace the path inside the quotes with the full path to your existing file.

   **Windows (PowerShell): copies directly to the clipboard**

   ```powershell
   [Convert]::ToBase64String([IO.File]::ReadAllBytes((Get-Item -LiteralPath '.\morphe.p12').FullName)) | Set-Clipboard
   ```

   **macOS (Terminal): copies directly to the clipboard**

   ```bash
   base64 < 'morphe.p12' | tr -d '\n' | pbcopy
   ```

   **Linux (Terminal): prints the line for you to copy**

   ```bash
   base64 -w 0 'morphe.p12'; printf '\n'
   ```

   On Linux, select the entire output line, even if it wraps visually. Don't copy the terminal prompt or the command itself. Nothing is printed on Windows or macOS because the command copies the answer directly.
4. Back on the `signing` environment page, add another secret named `KEYSTORE_BASE64` and paste the encoded text into **Secret**. Save it. Check that both secret names appear. GitHub doesn't show their values after saving. Overwrite your clipboard by copying some ordinary text, and clear the terminal scrollback after the Linux step.

If you reused a keystore with several keys, add `KEY_ALIAS` so GitHub knows which one to use. Add `KEY_PASSWORD` only if that key has a different password from the keystore. Neither extra secret is needed for the `morphe.p12` made in this guide.

## 5. Run a first build

Leave `config.json` and `patches.json` alone for your first run. The project already ships with app and patch settings. You can test one app without editing either file:

1. In your fork, open **Actions → Build Morphe-patched apps**.
2. Click **Run workflow**. Choose `main` in the branch menu. If the button isn't there, check that you enabled Actions in your fork and that you're signed into the account that owns it. GitHub requires the workflow file on the fork's default branch for manual runs.
3. In **apps**, enter `youtube` to build just YouTube. Use another short name from [`config.json`](config.json) if you prefer. Leave **force** unchecked for this test and click the green **Run workflow** button in the menu.
4. Open the new run in the list (refresh the page if it hasn't appeared yet). GitHub downloads the original APK, patches it, then signs and publishes it. If the run fails, open the failed job and expand the failed step to see the error.

For later runs, you can leave **apps** blank to check all configured apps and skip releases that are already up to date. Enter one or more names separated by commas to rebuild only those apps, even if their releases are current. To rebuild all compatible apps, leave **apps** blank and check **force**.

## 6. Find and install your APK

1. Open your fork's **Code** tab and click **Releases** in the sidebar (or add `/releases` to the end of the fork's main URL).
2. Open the release for the app you just built, such as a tag starting with `youtube-v`. Expand **Assets** and download the file ending in `.apk`. `SHA256SUMS` is for [checking the download](docs/checksums.md); `build-inputs.json` records how it was built. Neither is an installer.
3. Open the APK on your Android device. If Android asks for permission, allow **Install unknown apps** for the browser or file manager that opened it, then return to the install screen. Only install APKs you trust. If an app with the same package name was signed with a different key, Android won't install this one over it. Don't uninstall the old app until you've backed up any data you want to keep. Uninstalling can delete that data.

GitHub keeps the [two newest builds per app by default](docs/release-process.md#pruning-keep_count).

## 7. Set up Obtainium

[Obtainium](https://github.com/ImranR98/Obtainium#installation) is an Android app that checks your fork for newer APKs. Install it on your phone, then add each app you want to track once it has a release in your fork.

1. Open your fork's **Code** tab and scroll to **Releases & Obtainium**. After a build publishes from your fork's default branch, GitHub updates the README buttons to point to your fork.
2. Check the `owner/repository` name next to **Browse published releases**. If it matches your fork, tap **Add to Obtainium** next to the app you want, open the link in Obtainium, and confirm the import. Repeat for each app.
3. If the README still names the original repository, don't use those buttons. On Android, open **Obtainium → Add app** and paste your fork's repository URL, for example `https://github.com/YOUR-USERNAME/AutoMorpheBuilder`. Set **Release Tag Filter** to the value shown for the app in the README (`^youtube` for YouTube, `^ytmusic` for YouTube Music), then tap **Add**. Repeat for each app.

You can refresh the buttons without building another APK: in your fork, go to **Actions → Update patches.json from upstream repos → Run workflow**, select your default branch, and run it. If GitHub blocks automated README commits, the manual Obtainium setup still works.

## 8. Customize your fork

Choose **8a** or **8b**. [`config.json`](docs/configuration.md) controls which apps to build and where their patches come from. [`patches.json`](docs/configuration.md#patch-metadata-and-selections) controls individual patches. Never put secrets in either file.

When a change to `config.json` lands on your fork's `main` or `dev` branch, GitHub Actions automatically runs **Update patches.json from upstream repos** on that branch. It refreshes patch lists, including branch-only changes and repos already used by another app, and keeps your existing choices for matching patches. You can also run it manually from the **Actions** tab. This workflow does not build APKs.

### 8a. Use the Web UI

1. In your fork's **Code** tab, open `config.json` or `patches.json` and download the raw file.
2. Load it in the [AutoMorpheBuilder Web UI](https://nxn94.github.io/AutoMorpheBuilder-UI/), make your changes, and download the edited file.
   To opt an app into experimental APK versions, set its **Target APK version** to **Experimental**. This does not change its patch-release channel.
3. Back on GitHub, open the same file and click the pencil (**Edit this file**). Replace its contents with the text from the edited file, then click **Commit changes** to save it on `main`. The Web UI itself only downloads files; it doesn't save to GitHub.

### 8b. Edit the JSON files directly

1. In your fork's **Code** tab, open `config.json` or `patches.json` and click the pencil (**Edit this file**).
2. In `config.json`, remove an app's entry from `patch_repos` if you no longer want to build it. Use the [configuration reference](docs/configuration.md) to add an app or change other settings. In `patches.json`, set a patch to `false` to disable it. Whether `true` enables a patch that's off by default depends on the patch source.
3. Click **Commit changes** to save on `main`.

### Use more than one patch repository for an app

1. In `config.json`, keep the app's primary `repo` and `branch`. Add the other sources under [**Additional patch repositories** (`additional_patch_repos`)](docs/configuration.md#additional_patch_repos-optional). Use this instead of `extra_patches` for that app.
2. Set each extra repo's branch if needed (`main` is the default). Commit `config.json` to your fork's `main` or `dev` and wait for **Update patches.json from upstream repos** to finish. Then open `patches.json` on that branch. Each repo has its own patch toggles, even when two repos use the same patch name.
3. Save your choices and run **Build Morphe-patched apps**. The builder chooses the newest APK version supported by all enabled patches. If no version works with that combination, [check the conflicting patch](docs/troubleshooting.md#no-common-compatible-apk-version) before trying again.

### Other settings

- **Give a patch a value.** In `patches.json`, choose whether the patch runs. In `config.json`, open the app's `patch_options` (in the Web UI, under the app's Config entry) and set the option there. See [Clone YouTube with a custom package name](docs/configuration.md#example-clone-youtube-with-a-custom-package-name) for the exact keys and opt-in steps.
- **Install stable and dev side by side.** Create two build entries with the same original `source_package` but different installed package IDs and release names. See [the full example](docs/configuration.md#example-stable-and-dev-youtube-side-by-side).
- **Control daily builds.** Once scheduled Actions are enabled on your fork, GitHub checks the default branch daily at 05:15 UTC. To pause those builds without disabling manual runs, open **Settings → Secrets and variables → Actions → Variables → New repository variable**. Enter `DAILY_BUILDS` as the name and `paused` as the value. Remove that variable to resume.
- **Get Telegram notifications.** Follow the [Telegram setup](docs/release-process.md#optional-telegram-notifications). Put `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` under **Settings → Secrets and variables → Actions → New repository secret**, not under the `signing` environment. In `config.json`, `"telegram_changelog": "summary"` sends one overview; `"full"` adds the published app changelogs in follow-up messages. Both secrets are needed for either mode.
- **Use an APKMirror API account if you have one.** Add `APKMIRROR_API_USER` and `APKMIRROR_API_PASS` as repository secrets in the same place as the Telegram secrets. You don't need this account or a personal Google login to run the builder with its default download sources.

## If something doesn't work

- **GitHub says the signing secrets are missing.** Check the `signing` environment in your fork. Both `KEYSTORE_BASE64` and `KEYSTORE_PASSWORD` must be spelled exactly as shown. If the run is waiting for approval, check the environment's protection rules.
- **GitHub can't read the keystore or says the password is wrong.** Run `keytool -list -keystore morphe.p12` again locally to check the file and password. Recopy the Base64 text in full and update the secret if needed. If you reused a keystore with a separate key password, check `KEY_PASSWORD` too. Don't post any of these values in an issue.
- **There's no release.** Open the run in **Actions**. It may have found that releases were already current, or a download, patch, or signing step may have failed. Check the first failure and use the [troubleshooting guide](docs/troubleshooting.md).
- **Obtainium doesn't find the app.** Make sure your fork has a release for that app, and that your filter matches the start of the actual release tag.
