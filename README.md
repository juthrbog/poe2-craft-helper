# poe2-craft-helper-poc

This is a proof of concept for a Path of Exile 2 crafting helper. You copy an item in the game. The tool lists every prefix and suffix that the item can roll at its item level. It groups the mods by family and shows the tiers. It marks the mods that are already on the item.

The project has two parts. The command line tool shows that the data and the item text parser work. The overlay app shows the same list in a small window over the game. See [Overlay app](#overlay-app).

## Install

Download the installer from the [GitHub Releases page](https://github.com/juthrbog/poe2-craft-helper/releases). Its name ends with `-setup.exe`. Run it. The app needs Windows 10 or 11.

From version 0.4.0, the app can update itself. See [App updates](#app-updates). If you have version 0.3.0 or older, install 0.4.0 by hand one time. Download the installer and run it. Your settings stay.

## Requirements

You need Node.js 24 or later. Node runs the TypeScript files directly. The command line tool has no npm dependencies. The overlay app needs the npm packages and more tools. See [Overlay app](#overlay-app).

## Get the data

Run this command one time before you use the tool:

```
npm run build-data
```

The script downloads the modifier pages from poe2db.tw. It also downloads the base item list and the mod list from the RePoE export. It sends at most one request every 1.5 seconds. It saves the pages in `data/raw/` and does not download a saved page again. To download all pages again, add `-- --refresh`.

The script writes these files:

- `data/pages.json`: the list of poe2db item class pages.
- `data/bases.json`: the base items and the page for each base.
- `data/mods/<Page>.json`: the mods of one page.
- `data/keywords.json`: the hover cards. A hover card is a short text that explains a game word, for example "Fire Resistance". See [Keyword cards](#keyword-cards).
- `data/meta.json`: facts about this build of the data. `dataDate` is the UTC date of the newest downloaded page. `poe2dbVersion` and `repoeVersion` are the game versions that poe2db and RePoE show. The script reads them from the poe2db home page and the RePoE index page. It saves these pages in `data/raw/` too. If it cannot find a version, the value is `null`.

### Keyword cards

poe2db marks some words in the mod text, for example "Fire Resistance" or "Mark of the Abyssal Lord". It also links the name of each essence mod to its essence. For each marked word, poe2db has a hover card: a title and a short explanation. The script downloads each card one time into `data/raw/hover/` and writes all cards to `data/keywords.json`. It uses the same limit of one request every 1.5 seconds. If a card fails, the script writes a message, leaves out the card, and continues. At the end, it shows how many cards failed.

## Use the tool

1. In the game, put the mouse on an item and press Ctrl+C. The 1.0 client copies the advanced mod text. Older clients need Ctrl+Alt+C for it.
2. Run `npm run mods`. On Windows, the tool reads the item text from the clipboard.

You can also give the text in a file or on stdin:

```
node src/cli.ts item.txt
cat item.txt | node src/cli.ts
```

These flags change the output:

- `--all`: show every tier. Without it, the tool shows the best tier at the item level and the number of lower tiers.
- `--pool <name>`: show another mod pool, for example `desecrated`, `essence` or `perfect_essence`.
- `--json`: print JSON for other programs.

## Read the output

The first line shows the base, the item class, the rarity, the item level and the poe2db page. Each family uses one line in the PREFIXES and SUFFIXES sections. A `*` at the start means that this family is already on the item. `~w` is the weight of the tier. For a weapon that attacks, the next line shows the DPS. See [Weapon DPS](#weapon-dps). The last lines show the open prefix and suffix slots and the number of mods in the other pools.

The tool counts open slots like this: a Magic item has 1 prefix and 1 suffix. A Rare item has 3 prefixes and 3 suffixes. A Rare jewel has 2 and 2. For a Unique or an Unidentified item, the tool cannot count the slots.

## Weapon DPS

DPS is damage per second. The tool and the app show it for each weapon that has damage and attacks per second in its text. The number is the average hit multiplied by the attacks per second. The item text already includes quality, runes and mods.

- The number is for the weapon only. It does not include skills, passives, other gear or critical hits.
- For crossbows, the number does not include the reload time. The reload time is next to it.
- "DPS at 20% quality" shows the DPS after you raise the quality to 20%. Quality multiplies the physical damage only. The number can differ a little from the game, because the game rounds damage. The tool does not show it if the weapon has 20% quality or more, has no physical damage, or cannot change (for example, a corrupted weapon).
- Most wands, staves and sceptres do not show DPS, because their text has no attack damage.

## Limits

- Some poe2db pages hold more than one kind of base. For example, the shield pages hold armour, evasion and energy shield mods, and the Mana Flasks page lists a mod for life flasks only. The tool uses the spawn weights from the RePoE mod list to remove the mods that your base cannot roll. If the tool does not know the base, it does not remove mods.
- Plain item text has no mod headers. Then the tool finds the mods by their stat text, and the slot count is an estimate.
- Some families hold more than one stat, for example the duration of bleeding, poison or ignite. Each stat gets its own line with the same family name.
- If a mod on the item is not in the current data (for example, a mod from an older patch), or if it is from another pool and has no family in the normal pool (for example, some essence mods), the tool lists it below the open slots. Plain lines that the tool does not recognise are also listed there.
- poe2db has no mod data for these bases at this time:
  - Crest Shields.
  - Helmets, boots and gloves with all three attributes (str/dex/int), for example Grand Visage.
  - The Golden bases (for example Golden Plate). They have no attribute tag, so no armour page fits them.

## Overlay app

The overlay app is a small Windows app. It shows the possible mods of an item in a panel next to the mouse. The app uses Tauri 2. Tauri is a framework for desktop apps that uses the WebView2 browser engine. Windows 11 includes WebView2, so the app does not ship its own browser.

### Build the app

You need these tools on Windows:

- Node.js 24 or later, with npm.
- Rust (stable, MSVC toolchain) from https://rustup.rs.
- Visual Studio Build Tools with the C++ workload.

Do these steps in the project folder:

1. Run `npm install`.
2. If the `data/` folder is empty, run `npm run build-data`.
3. Run `npm run build-app`.

The `build-app` script first runs `npm run app-data`. That script copies the data files to `app/public/data/` in a smaller form. Then the script builds the app and the installer. The installer is in `src-tauri/target/release/bundle/nsis/`. Its name ends with `-setup.exe`.

The app ships the data. The app can also download newer data. See [Data updates](#data-updates).

### Use the app

1. Set the game to Windowed Fullscreen. The panel cannot show over the game in exclusive fullscreen mode.
2. Start the app. It shows an icon in the system tray. It has no main window.
3. In the game, put the mouse on an item and press Alt+D.

The panel shows the item, the [DPS of a weapon](#weapon-dps), the open prefix and suffix slots, and the mods that the item can roll. Click a row to see all tiers of that family. Rows with only one tier do not expand. Gray tiers need a higher item level. The buttons below the header change the mod pool, for example Essence or Desecrated. Press Esc or click × to close the panel. The game keeps the keyboard focus while the panel is open.

A word with a dotted underline has a keyword card, for example "Fire Resistance". Put the mouse on the word to see what it means. For an essence mod, put the mouse on the mod name to see the card of the essence. The text of the cards comes from poe2db.tw.

If the game is not the active window, Alt+D does not send a key. The app reads the item text that is on the clipboard now. The tray menu item "Show from clipboard" does the same.

The app finds the game by its process name (`PathOfExile*.exe`) or by its window class. A browser tab with "Path of Exile 2" in the title is not the game, so the app does not send Ctrl+C to it.

The panel window is only as tall as its content. The header, the pool buttons and the footer stay in view. Only the list of mods scrolls.

### Data updates

The footer of the panel shows the data that the app uses, for example:

```
Data: 2026-12-13 · poe2db 1.0.0 · bundled
```

The date is the day the data was downloaded from poe2db.tw. "poe2db 1.0.0" is the game version on poe2db at that time. "bundled" means that the app uses the data that came with the installer. "downloaded" means that the app uses a data update.

The app gets data updates from the GitHub release with the tag `data`. The release has two files. `manifest.json` gives the date of the data. `poe2-data.json.gz` holds all the data. The app downloads the data file only when its date is newer than the data in use. The app uses the new file only when its SHA-256 hash matches the manifest. A SHA-256 hash is a fingerprint of the file. The app keeps the downloaded data in the `data` folder in its app data folder.

Automatic updates: when the app starts, it checks for new data. While the app runs, it looks again one time each hour. After a check that worked, the app waits 24 hours before the next automatic check. If a check fails, for example because there is no internet, the app tries again after one hour. If new data is available, the app downloads it and uses it at once. You see nothing. Only the date in the footer changes.

Manual updates: click "Check for data updates" in the tray menu. A gray line in the tray menu then shows the result:

- "Data: 2026-12-13 (up to date)": you have the newest data.
- "Data updated to 2026-12-20": the app downloaded new data and uses it now.
- "Update check failed — see log": the check did not work. The file `poe2ch.log` in the configuration folder of the app tells why.

If an automatic check runs when you click, the line shows "Checking for data updates..." and then the result of that check.

If downloaded data causes problems, click "Use bundled data" in the tray menu. The app deletes the downloaded data and uses the data that came with the installer again. The next check can download new data again. To stop that, set `autoUpdateData` to `false`.

### App updates

From version 0.4.0, the app checks GitHub for a new version of the app. It checks at most one time each 24 hours: when it starts, and while it runs. The app does not download or install anything without a click.

If a new version is available, the tray menu shows the item "Install update 0.5.0 (restarts app)". The tooltip of the tray icon also shows "App update 0.5.0 available". When you click the item, these things occur:

1. The app closes the panel and downloads the update. The tray item shows "Downloading update 0.5.0…".
2. The app closes, and the installer starts. A small progress window shows. You do not have to click in it.
3. The installer starts the new version of the app.

Your settings and your downloaded data stay. They are in the app data folder, and the installer does not change that folder. The app checks the signature of the update before it installs it. The signature shows that the maintainer made the file. If the update fails, the tray item shows "App update failed — see log". The file `poe2ch.log` in the configuration folder of the app tells why.

To check now, click "Check for app updates" in the tray menu. While the check runs, the item shows "Checking for app updates…". If you have the newest version, the item shows "App is up to date (0.4.0)". If the check fails, the item shows "App update check failed — see log".

Sometimes new mod data needs a newer app. Then the data line in the tray menu shows "New data needs a newer app — install the app update". Install the app update, and the app can get the new data.

To stop the automatic check, set `checkAppUpdates` to `false` in `settings.json`. "Check for app updates" in the tray menu works in both cases.

### Change the settings

The hotkey is in the file `settings.json` in the configuration folder of the app. The app makes the file the first time it starts. If the file has no `autoUpdateData` key or no `checkAppUpdates` key, the app adds it and keeps your other keys. The tray menu item "Open settings file" opens it. The file looks like this:

```
{ "hotkey": "Alt+D", "autoUpdateData": true, "checkAppUpdates": true }
```

The file can have these keys:

- `hotkey`: the key combination that shows the panel. The default is `"Alt+D"`.
- `autoUpdateData`: `true` lets the app check for new data automatically (see [Data updates](#data-updates)). `false` stops the automatic check. "Check for data updates" in the tray menu works in both cases. The default is `true`.
- `checkAppUpdates`: `true` lets the app check for a new app version automatically (see [App updates](#app-updates)). `false` stops the automatic check. The app never installs an update without a click. The default is `true`.
- `dataManifestUrl`: the address of `manifest.json`. This key is not in the file at first. Add it only for tests. Without it, the app uses `https://github.com/juthrbog/poe2-craft-helper/releases/download/data/manifest.json`. The address must start with `https://`. For a test server on your own computer, `http://127.0.0.1` and `http://localhost` also work. With `http`, the app does not follow redirects.

After you change the file, quit the app from the tray menu and start it again.

To change the hotkey, write a new key combination, for example `"Ctrl+Shift+D"`. Then quit the app from the tray menu and start it again. If the app cannot read the hotkey, it uses Alt+D.

The app also uses Alt+D if the hotkey is one of these:

- Escape. The app uses Escape to close the panel.
- Ctrl+C with or without other keys. The app sends Ctrl+C to the game.
- A key without Ctrl, Alt or Win, for example `D` or `Shift+D`. Such a hotkey would block normal typing.

### Game rules

Grinding Gear Games allows tools that do one action for one key press. The app follows that rule:

- One hotkey press sends one Ctrl+C key press to the game. Ctrl+C copies the item text.
- The app reads the clipboard for that one copy only. It does not clear the clipboard. It saves all of the clipboard (text, formatted text, images and copied files) before the copy, and puts it back after the game wrote the item text. If the game writes nothing, the app changes nothing. If the game is slow, the app watches 1.5 seconds more and puts your clipboard back when the late item text comes.
- If another program holds the clipboard, the app does not send a key. It reads the clipboard instead.
- The app does not read the memory of the game and does not change game files.

### Develop the app

- `npm run dev` starts the app with live reload.
- `npm run vite-dev` starts only the web part on http://localhost:1420. In a normal browser, the page shows a test form. Paste item text there and click Render.
- `npm test` also tests the panel code in `app/view.ts` and `app/ui.ts`.

Two environment variables help you test the app without the keyboard or the tray:

- `POE2CH_DEBUG_ITEM_FILE`: the path of a text file with item text. The app shows this item a few seconds after it starts.
- `POE2CH_DEBUG_TRAY`: tray menu actions to run after start. Write each action as `id@seconds`, separated by commas. Only the update actions are allowed: `check-data`, `use-bundled-data`, `check-app` and `install-app`. Example: `check-data@5,use-bundled-data@15`. Do not use `install-app` with your installed app. It installs an update and restarts the app.

To test data updates on your computer:

1. Make a copy of `data/meta.json`. Then change `builtAt` in `data/meta.json` to a later time. The app downloads only data with a later `dataDate`, or the same `dataDate` and a later `builtAt`.
2. Run `npm run publish-data`. Without `--upload`, it only writes the files to `dist-data/`.
3. Put the copy of `data/meta.json` back. Then the app keeps the older data, and `npm run dev` does not copy the test date into the app.
4. Serve `dist-data/` on your computer, for example with `npx http-server dist-data -p 8765`.
5. Add `"dataManifestUrl": "http://127.0.0.1:8765/manifest.json"` to `settings.json` and start the app.
6. Click "Check for data updates" in the tray menu.

### Publish new data

The maintainer does these steps after a game patch:

1. Run `npm run build-data -- --refresh`. The script downloads all pages again. Without `--refresh`, it uses the saved pages and the data does not change. If a page fails, the script ends with an error. Then run it again.
2. Run `npm test`. All tests must pass.
3. Run `npm run publish-data -- --upload`.

The `publish-data` script writes `dist-data/poe2-data.json.gz` and `dist-data/manifest.json`. Then it checks the data. Each page must have mods, and there must be at least as many pages as in the data of the app (`app/public/data/pages.json`). If a check fails, the script does not upload. Add `--force` to upload anyway.

With `--upload`, the script puts the two files on the `data` release of `juthrbog/poe2-craft-helper`. It replaces the old files. It uploads the data file first and `manifest.json` last. It also writes the release notes again with the new date. If the release does not exist, the script makes it. The `data` release is never marked as "Latest", so the "Latest" release is always an installer. You need the GitHub CLI (`gh`), logged in with write access to the repository. Without `--upload`, the script only writes the files.

The apps of all users get the new data within about 24 hours, at their next start, or when they click "Check for data updates". You do not have to make a new installer. Make a new installer only when the app code changes. Run `npm run build-app` for it. It also puts the newest data in the installer.

### Publish an app update

App updates use a signing key. A signing key is a private file that proves that the maintainer made the update. The app contains the public part of the key. It installs only an update with a signature from the private key.

Make the key one time:

```
npx tauri signer generate -w "$HOME/.tauri/poe2-craft-helper.key"
```

The command asks for a password. It writes the private key to `~/.tauri/poe2-craft-helper.key` and the public key to `~/.tauri/poe2-craft-helper.key.pub`. Put the text of the `.key.pub` file in `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`.

Do not put the private key in the repository. Do not lose the private key or its password. Keep a backup copy of the key file and of the password in a safe place, for example a password manager. If you lose either one, you cannot sign updates. Then all users must install the next version by hand.

To publish a new app version:

1. Change the version to the same number in `package.json`, `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`.
2. If the data must be new, run `npm run build-data -- --refresh`.
3. Run `npm test`. All tests must pass.
4. Commit the changes and push them to `main`.
5. Write the release notes in a file outside the repository, for example `../notes-0.5.0.md`.
6. Run `npm run publish-app -- --upload --notes-file ../notes-0.5.0.md`.

The `publish-app` script does these steps:

1. It makes sure that the three versions are the same and that the updater configuration is safe. The public key must be real, the addresses must use `https`, and `requireSignedVersion` must be `true`. The file `src-tauri/tauri.windows.conf.json` must not exist, because tauri build reads it and the script does not check it.
2. It finds the signing key. It uses `TAURI_SIGNING_PRIVATE_KEY` if you set it. If not, it uses `~/.tauri/poe2-craft-helper.key`.
3. It builds the app with `src-tauri/tauri.release.conf.json`. That file tells tauri to sign the installer. Tauri asks for the key password. If `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` is set, tauri uses it and does not ask.
4. It checks the `.sig` signature file with the public key in `tauri.conf.json`, in the same way as the app does. It also checks that the signed version is the app version. If the private key does not match the public key, the script stops. Then no app gets an update that it cannot install.
5. It writes the installer, its `.sig` signature file and `latest.json` to `dist-app/`. The app reads `latest.json` to find a new version.

With `--upload`, the script also does these steps:

1. It makes sure that the git tree has no changes and that your commit is on `origin/main`. It stops if the release tag (for example `v0.5.0`) already exists. If a draft release from a failed run exists, the script tells you the command that deletes it.
2. It makes sure that the public key is the same as in the "Latest" release. Installed apps know only that key. If you really changed the key, add `--new-key`. Then all users must install the new version by hand.
3. After the build, it makes sure again that the git tree has no changes.
4. It makes a draft release, uploads the installer and the `.sig` file, and uploads `latest.json` last.
5. It publishes the release and marks it as "Latest".
6. It makes sure that `releases/latest/download/latest.json` gives the new version, and that the `data` release is not "Latest".

The `data` release of `publish-data` must never be "Latest". The apps read `latest.json` from the "Latest" release. If the `data` release is "Latest", no app finds an update.

For a test, add `--prerelease <tag>`, for example `--prerelease v0.5.0-test.1`. The script marks that release as a prerelease and never as "Latest". The addresses in its `latest.json` point to that tag. Installed apps do not see a prerelease. Add `--replace` to delete an older prerelease with the same tag first.

`npm run build-app` makes an installer without a signature and without the key. Use it for your own tests.

## Run the tests

```
npm test
```

## Data and credits

The mod data comes from [poe2db.tw](https://poe2db.tw). Thank you to the poe2db team. The base item list and the mod spawn weights come from the [RePoE fork](https://repoe-fork.github.io/poe2/).

The poe2db data is under the CC BY-NC-SA 4.0 license. You can use and share it for free, but not for commercial use, and you must name poe2db as the source. This tool is free and non-commercial. The data files in `data/` and the data updates on GitHub use the same license. See [data/LICENSE-DATA.md](data/LICENSE-DATA.md).

The weights are community estimates. They are not official numbers from the game. A missing weight means that nobody knows it yet.

This tool is not affiliated with or endorsed by Grinding Gear Games. Path of Exile is a trademark of Grinding Gear Games.

## License

The code is under the MIT license. See [LICENSE](LICENSE).

The MIT license covers only the code. It does not cover the mod data. The data belongs to its sources: poe2db.tw, the RePoE fork and Grinding Gear Games. See [Data and credits](#data-and-credits) and [data/LICENSE-DATA.md](data/LICENSE-DATA.md).

The generated data files are not in this repository. To make them, run `npm run build-data`.
