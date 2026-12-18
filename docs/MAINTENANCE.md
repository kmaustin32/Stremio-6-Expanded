# Keeping Stremio 6 Expanded up to date

This guide covers merging official Stremio shell updates and publishing a stable Windows release. You'll need Git, a text editor, and write access to the Expanded repository. GitHub Actions builds and tests the installer and portable ZIP.

Use **PowerShell** in the Expanded checkout. The examples use **5.3.3**. Replace that example with your chosen version everywhere it appears. Run each command in order and stop if one fails. A conflict during the upstream merge is handled in step 3.

## 1. Verify your checkout and start a branch

If you're setting up a new computer, open PowerShell in the folder where you keep your projects and run:

```powershell
git clone https://github.com/kmaustin32/Stremio-6-Expanded.git
Set-Location Stremio-6-Expanded
```

From the checkout, verify the remotes and check for local changes:

```powershell
git remote -v
git status --short
```

- **origin** should point to https://github.com/kmaustin32/Stremio-6-Expanded.git.
- **upstream** should point to https://github.com/Stremio/stremio-shell-ng.git.
- If the status command lists files, commit or stash your work before starting.

If **upstream** is missing, add it once:

```powershell
git remote add upstream https://github.com/Stremio/stremio-shell-ng.git
```

Fetch upstream and create a branch from your fork's current **main**:

```powershell
git switch main
git pull --ff-only origin main
git fetch --no-tags upstream main
git switch -c maintenance/5.3.3
```

## 2. Review and merge the official commits

```powershell
git log --oneline HEAD..upstream/main
git diff --stat HEAD...upstream/main
git merge --no-ff --no-commit upstream/main
git status
```

The log lists upstream commits that your branch doesn't contain. The merge keeps both projects' histories and stops before committing so you can review the result. If the log is empty and Git says **Already up to date**, there are no new official shell commits to integrate.

## 3. Resolve conflicts and commit the merge

If Git reports conflicts, list the affected files:

```powershell
git diff --name-only --diff-filter=U
```

1. Open each file in your editor's merge view. **Current** (or **HEAD**) is Expanded. **Incoming** is the official shell.
2. Resolve each conflict separately. Combine both changes where needed. For example, a merge can bring in upstream's updater changes while preserving Expanded's GitHub update channel and its dependencies. Check playback routing, profile paths, the installer, and the release workflow when upstream touches them. See [Expanded's upstream checklist](UPSTREAM.md).
3. Remove any conflict markers, save the file, and stage it with **git add --** followed by the file's path. Then check **git status** again. It should report no unmerged paths.
4. Review the staged changes and finish the merge:

```powershell
git diff --cached --stat
git diff --cached --check
git commit -m "Merge official Stremio shell updates"
```

If you want to start over while a merge is in progress, run **git merge --abort**. This returns the maintenance branch to its state before the merge and discards the conflict-resolution edits. For help reading conflict markers, see [GitHub's merge conflict guide](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/resolving-a-merge-conflict-using-the-command-line).

## 4. Set the Expanded version and update the notes

Pick an unused version on [GitHub Releases](https://github.com/kmaustin32/Stremio-6-Expanded/releases). A stable release uses a plain number in Cargo, such as **5.3.3**, and a tag like **custom-v5.3.3**.

| File | What to edit |
| --- | --- |
| [Cargo.toml](../Cargo.toml) | Set the version under **[package]** to the new Expanded version. |
| [Cargo.lock](../Cargo.lock) | Match the version in the **stremio-shell-ng** package entry. Review any dependency changes from the upstream merge. |
| [README.md](../README.md) | Add a **What's new** section for the Expanded release. |
| [docs/UPSTREAM.md](UPSTREAM.md) | Record the official shell commit you merged. Use **git rev-parse upstream/main** to get its ID. |
| [Windows release workflow](../.github/workflows/custom-preview.yml) | Under **Publish verified release files**, replace the old release-note bullets with a summary of this update. |

Commit the version and notes and push the maintenance branch:

```powershell
git add -- Cargo.toml Cargo.lock README.md docs/UPSTREAM.md .github/workflows/custom-preview.yml
git diff --cached --check
git commit -m "Prepare Stremio 6 Expanded 5.3.3"
git push -u origin maintenance/5.3.3
```

## 5. Wait for tests and try the build

1. Open [GitHub Actions](https://github.com/kmaustin32/Stremio-6-Expanded/actions) and open the **Continuous integration** run for your maintenance branch. Make sure it passed on your latest commit. It checks the Rust code, hosted interface, and rendered video.
2. For playback, installer, or server changes, you can test a Windows package before publishing. In Actions, open **Build and publish Windows release**, select **Run workflow**, and choose your maintenance branch. The run puts the installer and portable ZIP under **Artifacts**. Pushing a release tag is what publishes them to Releases.
3. In the test build, start playback and try the features most likely to be affected by the merge. For player changes, test **Alt+X** for Playback Tools, **Ctrl+B** for Ambient Blur, and **Ctrl+Shift+C** to crop a video with baked-in bars and restore the frame. Try a video without bars and check **FSR** and **Anime4K**. For interface changes, check that Library lists and artwork load and that **Settings → Help and about** shows the Expanded update controls.

If a check fails, open the failed step in Actions, make any fix on your maintenance branch, and rerun CI before publishing.

## 6. Update main and publish stable

Once the maintenance branch passes, run:

```powershell
git switch main
git pull --ff-only origin main
git merge --ff-only maintenance/5.3.3
git tag -a custom-v5.3.3 -m "Stremio 6 Expanded 5.3.3"
git push --atomic origin main refs/tags/custom-v5.3.3
```

If the fast-forward merge fails because **main** advanced, stop before tagging. Switch back to your maintenance branch, merge **origin/main**, resolve any conflicts, push it, and wait for CI again. Then retry this step.

The tag starts **Build and publish Windows release**. After its checks pass, GitHub creates the stable release with the Windows x64 installer, portable ZIP, and **SHA256SUMS.txt**. Keep any published tag fixed. Use a new version for corrections.

## 7. Verify the published release

1. Check that **Build and publish Windows release** completed successfully on the tag.
2. Open [Releases](https://github.com/kmaustin32/Stremio-6-Expanded/releases) and verify the new version is **Latest** and includes all three downloads.
3. Compare the branch and tag on GitHub:

```powershell
git ls-remote origin 'refs/heads/main' 'refs/tags/custom-v5.3.3^{}'
```

The two commit IDs should match right after publishing. If **main** moves forward later, fetch it and check that it still contains the release commit:

```powershell
git fetch origin main
git merge-base --is-ancestor custom-v5.3.3 origin/main
$LASTEXITCODE
git log --oneline custom-v5.3.3..origin/main
```

An exit code of **0** means the release is included. The log lists any commits added since it was released.

To verify a downloaded file from your Downloads folder, run **Get-FileHash -Algorithm SHA256** with the installer or ZIP filename and compare the hash with the corresponding entry in **SHA256SUMS.txt**.
