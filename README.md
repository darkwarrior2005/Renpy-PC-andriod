# Ren'Py PC to Android

A web page that turns a zipped Ren'Py PC game into an Android app you can install.

**Use it here: https://darkwarrior2005.github.io/Renpy-PC-andriod/**

1. Choose the zip of the game's PC version.
2. Check the name, icon and screen direction, then press **Make the APK**.
3. Scan the QR code with a phone, or open the link on it. The APK downloads to the phone, and you install it from there.

There is nothing to set up. The page builds the APK in your browser and stores it nowhere else.

## The QR code and link

The link works for anyone you give it to, and the APK goes straight from your browser to theirs.

- **Keep the tab open.** The link stops working when you close it, or when you convert another game.
- **Same Wi-Fi is best.** Over the internet it depends on both networks, and some mobile networks block direct connections.
- **Large games take a while**, about 2 to 5 minutes for 1.6 GB over our test Wi-Fi.
- If you are already on the phone you want to install it on, choose **Save the APK here** instead.

## Edit a save

**https://darkwarrior2005.github.io/Renpy-PC-andriod/edit/** opens a Ren'Py `.save` file and lets you change its values, such as money, names or points. It works with saves from the PC version and from converted games. Like the converter, it runs in your browser and uploads nothing.

- Keep a copy of the original, and give the edited file exactly the same name.
- On a PC, saves are in the game's `game/saves` folder or in `%APPDATA%\RenPy`.
- On a phone they are in `Android/data/com.renpy2apk.vn_…/files/saves`. Recent Android versions hide that folder from browsers, so copy the file over USB from a PC.
- Newer games ask once whether you trust an edited save, because it no longer has your device's signature.
- Values that the game set on the line you saved on may be set again when you load. The page marks them.
- The `persistent` file (unlocked galleries, settings) can't be edited. Ren'Py ignores it once it has been changed.

## What you need

- A current version of Chrome, Edge, Firefox or Safari, on a computer or a phone.
- A phone with Android 7 or newer.
- Free storage of about twice the size of the game.

Android asks for permission the first time you install an app from outside the Play Store. That prompt can't be skipped.

## Limits

- **2 GB.** Android doesn't install bigger APKs, so bigger games can't be converted.
- **Windows-only code.** Features that rely on `.dll` or `.pyd` files, such as Steam or Discord, won't work on a phone. The page warns you when it finds some.
- **Layout.** Games use their PC layout, so text and buttons can be small on a phone. If the game has a good phone layout of its own, choose it under **Buttons and text**. Many games never finished theirs, and dialogue can end up outside its box.
- **Version differences.** Games run on Ren'Py 8.6.2 or 7.8.7, whichever matches the game's own version line. Most games work, but one that depends on the quirks of an older version may not.
- **Updates.** Your browser keeps the key that signs your apps. If you clear its site data or switch browsers, uninstall the old app before you install a new version. Uninstalling deletes its saves.

Only convert games that you made or are allowed to copy.

## How it works

`docs/shells/` holds two prebuilt Android apps that contain the Ren'Py engine and no game, one for Ren'Py 8 and one for Ren'Py 7 and older. The page:

1. finds the game and its Ren'Py version in the zip (`game.js`),
2. copies the matching shell and adds the game files (`convert.js`, `zip.js`), unpacking `.rpa` archives because Ren'Py can't open them inside an APK (`rpa.js`),
3. sets the name, icon, version and app id (`resources.js`, `icons.js`),
4. signs the APK (`sign.js`),
5. offers it to other devices over WebRTC (`share.js`) with a QR code (`qr.js`). The download page (`get/`, `get.js`) passes the pieces to a service worker (`get/sw.js`), which turns them into a normal download.

The two browsers find each other through [PeerJS's](https://peerjs.com/) free public server and public STUN servers from Google and Cloudflare. Those see the devices' network addresses, but not the file.

The save editor reads the save's Python pickle as data and never runs it (`pickle.js`), then finds and changes the values (`save.js`, `edit.js`).

It is plain JavaScript with no dependencies and no server of its own. GitHub Pages serves the `docs` folder as it is.

## Development

Run the site locally, then open http://localhost:8123:

    python -m http.server 8123 --directory docs

Run the tests (Node 22 or newer):

    node --test

Rebuild the shells, for example after a Ren'Py release. Change the versions in `ENGINES` first. This works on Windows, downloads about 1 GB of build tools into `toolchain/`, and asks you to accept Google's [Android SDK terms](https://developer.android.com/studio/terms):

    python tools/build_shells.py

The conversion tests also need sample games. Export "The Question" as a PC zip from each Ren'Py version, and save it as `toolchain/samples/8/the_question-7.0-pc.zip` and `toolchain/samples/7/the_question-7.0-pc.zip`.

## Credits

The shells contain [Ren'Py](https://www.renpy.org/) and the libraries it uses. Their licenses are next to the shells, in `docs/shells/`. This project is not affiliated with Ren'Py.
