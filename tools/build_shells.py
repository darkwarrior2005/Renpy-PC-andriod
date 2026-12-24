"""Builds the shell APKs that the web page fills with games.

    python tools/build_shells.py --accept-licenses

Only the maintainer runs this, once per Ren'Py release. It downloads Ren'Py,
Java and the Android SDK into toolchain/, builds an empty game for each engine
with Ren'Py's own Android packager (RAPT), and writes docs/shells/renpy*.apk.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TOOLS = ROOT / "toolchain"
SHELLS = ROOT / "docs" / "shells"

# Ren'Py 8 runs Python 3 and Ren'Py 6/7 run Python 2, so a game has to stay on
# its own side of that line. Within a line, newer engines load older games.
ENGINES = {8: "8.6.2", 7: "7.8.7"}

# Placeholders that docs/js/convert.js replaces; keep both files in step.
SHELL_PACKAGE = "com.renpy2apk.shellpackage"
SHELL_TITLE = "RENPY2APK_TITLE"
SHELL_VERSION = "987.654.321"

# Added to games so that phones use the layout made for bigger screens. Many PC
# games never finished Ren'Py's separate "small" layout, and text ends up
# outside its box. Touch controls stay on. TVs keep their own layout.
LAYOUT_SCRIPT = """\
python early:
    if "tv" not in config.variants:
        config.variants = [{"small": "medium", "phone": "tablet"}.get(i, i) for i in config.variants]
"""

JDK_MAJOR = 21  # what RAPT in both engines above requires
ANDROID_CMDLINE_TOOLS = "https://dl.google.com/android/repository/commandlinetools-win-11076708_latest.zip"
ANDROID_PACKAGES = ["platform-tools", "platforms;android-35", "platforms;android-36"]
ANDROID_TERMS = "https://developer.android.com/studio/terms"


class BuildError(Exception):
    """A problem to show as a plain message, not a traceback."""


def say(message):
    print(message, flush=True)


def fetch(url, dest, sha256=None):
    """Downloads url to dest, showing progress and verifying the checksum."""
    request = urllib.request.Request(url, headers={"User-Agent": "renpy2apk"})
    partial = dest.with_name(dest.name + ".part")
    digest = hashlib.sha256()
    with urllib.request.urlopen(request, timeout=60) as response, open(partial, "wb") as out:
        total = int(response.headers.get("Content-Length") or 0)
        done = 0
        shown = -1
        while chunk := response.read(1024 * 1024):
            out.write(chunk)
            digest.update(chunk)
            done += len(chunk)
            percent = done * 100 // total if total else 0
            if percent // 10 != shown:
                shown = percent // 10
                say(f"    {dest.name}: {done // 1024**2} of {total // 1024**2} MB")
    if total and done != total:
        raise BuildError(f"The download of {dest.name} was cut off. Run this again.")
    if sha256 and digest.hexdigest() != sha256:
        partial.unlink()
        raise BuildError(f"{dest.name} failed its checksum, so it was not used. Run this again.")
    partial.replace(dest)


def fetch_text(url):
    request = urllib.request.Request(url, headers={"User-Agent": "renpy2apk"})
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read().decode("utf-8")


def install_archive(url, dest, inner, sha256=None):
    """Downloads a zip and moves its `inner` folder to dest, all or nothing."""
    staging = TOOLS / "staging"
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(parents=True)
    archive = staging / url.rsplit("/", 1)[1]
    fetch(url, archive, sha256)
    say(f"    unpacking {archive.name}")
    with zipfile.ZipFile(archive) as z:
        z.extractall(staging / "out")
    dest.parent.mkdir(parents=True, exist_ok=True)
    (staging / "out" / inner).rename(dest)
    shutil.rmtree(staging, ignore_errors=True)


def ensure_jdk():
    home = TOOLS / f"jdk-{JDK_MAJOR}"
    if not home.is_dir():
        say(f"  Java {JDK_MAJOR} (Eclipse Temurin)")
        info = json.loads(fetch_text(
            f"https://api.adoptium.net/v3/assets/latest/{JDK_MAJOR}/hotspot"
            "?architecture=x64&image_type=jdk&os=windows&vendor=eclipse"
        ))[0]
        package = info["binary"]["package"]
        install_archive(package["link"], home, info["release_name"], package["checksum"])
    return home


def ensure_engine(version):
    home = TOOLS / f"renpy-{version}"
    base = f"https://www.renpy.org/dl/{version}"
    if home.is_dir() and (home / "rapt").is_dir():
        return home

    say(f"  Ren'Py {version} and its Android support")
    sums = dict(
        (name, digest)
        for digest, name in re.findall(r"^([0-9a-f]{64}) (\S+)$", fetch_text(f"{base}/checksums.txt"), re.M)
    )
    for part, dest, inner in (
        ("sdk", home, f"renpy-{version}-sdk"),
        ("rapt", home / "rapt", "rapt"),
    ):
        name = f"renpy-{version}-{part}.zip"
        if name not in sums:
            raise BuildError(f"renpy.org lists no checksum for {name}.")
        if not dest.is_dir():
            install_archive(f"{base}/{name}", dest, inner, sums[name])
    return home


def ensure_android_sdk(jdk, accept_licenses):
    sdk = TOOLS / "android-sdk"
    manager = sdk / "cmdline-tools" / "latest" / "bin" / "sdkmanager.bat"
    if all((sdk / p.replace(";", "/")).is_dir() for p in ANDROID_PACKAGES):
        return sdk

    if not accept_licenses:
        say(f"\nBuilding Android apps needs Google's Android SDK. Its terms are at:\n  {ANDROID_TERMS}")
        try:
            accept_licenses = input("Do you accept the Android SDK terms and licenses? yes/no> ").strip().lower() in ("y", "yes")
        except EOFError:
            pass
        if not accept_licenses:
            raise BuildError("The Android SDK terms were not accepted, so an APK cannot be built.")

    say("  Android SDK")
    if not manager.is_file():
        install_archive(ANDROID_CMDLINE_TOOLS, manager.parent.parent, "cmdline-tools")
    env = dict(os.environ, JAVA_HOME=str(jdk))
    for args in (["--licenses"], ANDROID_PACKAGES):
        result = subprocess.run(
            [str(manager), f"--sdk_root={sdk}", *args],
            input="y\n" * 100, encoding="utf-8", errors="replace", env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        )
        if result.returncode:
            raise BuildError("Installing the Android SDK failed:\n" + result.stdout[-2000:])
    return sdk


def engine_python(engine):
    for name in ("py3-windows-x86_64", "py2-windows-x86_64"):
        python = engine / "lib" / name / "python.exe"
        if python.is_file():
            return python
    raise BuildError(f"The Ren'Py engine in {engine} is incomplete. Delete that folder and try again.")


def patch(path, pattern, replacement):
    text = path.read_text(encoding="utf-8")
    text, count = re.subn(pattern, replacement, text)
    if not count:
        raise BuildError(f"{path} no longer contains {pattern!r}; RAPT has changed.")
    path.write_text(text, encoding="utf-8")


def prepare_rapt(rapt, sdk):
    (rapt / "sdk.txt").write_text(str(sdk), encoding="utf-8")
    # The page signs with scheme v2 only, which Android 7 (API 24) introduced.
    patch(rapt / "templates" / "app-build.gradle", r"(minSdkVersion(?: =)?) \d+", r"\1 24")
    # Compressed libraries need no page alignment, which the page does not do.
    patch(
        rapt / "templates" / "app-build.gradle",
        r"jniLibs \{(\s*)(?:useLegacyPackaging = true\s*)?", r"jniLibs {\1useLegacyPackaging = true\1",
    )
    # Keep readable resource names, so the page can find the icons to replace.
    properties = rapt / "prototype" / "gradle.properties"
    setting = "android.enableResourceOptimizations=false"
    if setting not in properties.read_text(encoding="utf-8"):
        with open(properties, "a", encoding="utf-8") as f:
            f.write(f"\n{setting}\n")


def make_project(project, jdk):
    """An empty game that carries the placeholders."""
    game = project / "game"
    game.mkdir(parents=True)
    (game / "script.rpy").write_text(
        f'define config.name = "{SHELL_TITLE}"\n'
        f'define config.version = "{SHELL_VERSION}"\n'
        f'define build.name = "shell"\n'
        "label start:\n    return\n",
        encoding="utf-8",
    )
    (project / "android.json").write_text(json.dumps({
        "name": SHELL_TITLE,
        "icon_name": SHELL_TITLE,
        "package": SHELL_PACKAGE,
        "version": SHELL_VERSION,
        "orientation": "sensorLandscape",
        "permissions": ["VIBRATE", "INTERNET"],
        "store": "none",
    }), encoding="utf-8")
    # Gradle insists on a key; the page replaces this signature with its own.
    subprocess.run(
        [str(jdk / "bin" / "keytool.exe"), "-genkey", "-keystore", str(project / "android.keystore"),
         "-alias", "android", "-keyalg", "RSA", "-keysize", "2048", "-keypass", "android", "-storepass", "android",
         "-dname", "CN=shell", "-validity", "20000"],
        check=True, capture_output=True,
    )
    shutil.copy(project / "android.keystore", project / "bundle.keystore")


def strip_shell(source, dest):
    """Copies the APK without the empty game and the throwaway signature."""
    signature = re.compile(r"META-INF/(MANIFEST\.MF|.*\.(SF|RSA|DSA|EC))$")
    with zipfile.ZipFile(source) as src, zipfile.ZipFile(dest, "w") as dst:
        for info in src.infolist():
            if info.filename.startswith("assets/x-game/") or signature.match(info.filename):
                continue
            if info.filename.endswith(".so") and info.compress_type == zipfile.ZIP_STORED:
                raise BuildError(f"{info.filename} is not compressed, so Android would refuse to install the APK.")
            entry = zipfile.ZipInfo(info.filename)
            entry.compress_type = info.compress_type
            dst.writestr(entry, src.read(info), compresslevel=9)


def build_layout_script(line, version):
    """Compiles LAYOUT_SCRIPT, because games on Android can only load compiled scripts."""
    engine = ensure_engine(version)
    project = TOOLS / f"layout-{line}"
    shutil.rmtree(project, ignore_errors=True)
    (project / "game").mkdir(parents=True)
    script = project / "game" / "renpy2apk_layout.rpy"
    script.write_text(LAYOUT_SCRIPT, encoding="utf-8")
    result = subprocess.run(
        [str(engine_python(engine)), "renpy.py", "--savedir", str(project / "saves"), str(project), "compile"],
        cwd=engine, env=dict(os.environ, SDL_VIDEODRIVER="dummy", SDL_AUDIODRIVER="dummy", RENPY_SIMPLE_EXCEPTIONS="1"),
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf-8", errors="replace",
    )
    compiled = script.with_suffix(".rpyc")
    if result.returncode or not compiled.is_file():
        raise BuildError("The layout script did not compile:\n" + result.stdout[-2000:])
    SHELLS.mkdir(parents=True, exist_ok=True)
    shutil.copy(compiled, SHELLS / f"renpy{line}-layout.rpyc")
    shutil.rmtree(project)


def build_shell(line, version, jdk, sdk):
    say(f"Building the Ren'Py {version} shell...")
    engine = ensure_engine(version)
    rapt = engine / "rapt"
    prepare_rapt(rapt, sdk)
    work = TOOLS / f"shell-{line}"
    shutil.rmtree(work, ignore_errors=True)
    shutil.rmtree(rapt / "project", ignore_errors=True)
    make_project(work / "project", jdk)
    env = dict(
        os.environ,
        JAVA_HOME=str(jdk),
        GRADLE_USER_HOME=str(TOOLS / "gradle"),
        RAPT_NO_TERMS="1",
        RENPY_SIMPLE_EXCEPTIONS="1",
        RENPY_PATH_TO_SAVES=str(work / "saves"),
        SDL_VIDEODRIVER="dummy",
        SDL_AUDIODRIVER="dummy",
    )
    env.pop("ANDROID_HOME", None)
    env.pop("ANDROID_SDK_ROOT", None)

    log = TOOLS / f"shell-{line}.log"
    with open(log, "wb") as out:
        code = subprocess.run(
            [str(engine_python(engine)), "renpy.py", "launcher", "android_build",
             str(work / "project"), "--destination", str(work / "apk")],
            cwd=engine, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT,
        ).returncode
    apks = list((work / "apk").glob("*.apk"))
    if code or not apks:
        lines = log.read_text(encoding="utf-8", errors="replace").splitlines()
        raise BuildError("The build failed:\n" + "\n".join(lines[-30:]) + f"\nFull log: {log}")

    SHELLS.mkdir(parents=True, exist_ok=True)
    dest = SHELLS / f"renpy{line}.apk"
    strip_shell(apks[0], dest)
    shutil.copy(engine / "LICENSE.txt", SHELLS / f"renpy{line}-LICENSE.txt")
    shutil.rmtree(work)
    say(f"  {dest.relative_to(ROOT)}: {dest.stat().st_size / 1024**2:.0f} MB")


def main():
    parser = argparse.ArgumentParser(description="Build the shell APKs that the web page uses.")
    parser.add_argument("--accept-licenses", action="store_true", help=f"accept the Android SDK terms ({ANDROID_TERMS})")
    parser.add_argument("--engine", type=int, choices=sorted(ENGINES), help="build only one engine's shell")
    args = parser.parse_args()
    if os.name != "nt":
        sys.exit("This script is written for Windows.")
    try:
        TOOLS.mkdir(exist_ok=True)
        jdk = ensure_jdk()
        sdk = ensure_android_sdk(jdk, args.accept_licenses)
        for line, version in ENGINES.items():
            if args.engine in (None, line):
                build_layout_script(line, version)
                build_shell(line, version, jdk, sdk)
    except (BuildError, OSError, subprocess.CalledProcessError) as e:
        sys.exit(f"\n{type(e).__name__}: {e}")


if __name__ == "__main__":
    main()
