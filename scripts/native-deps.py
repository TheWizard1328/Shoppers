"""Print every Capacitor package a commit resolves, from package.json + package-lock.json.

Used by .github/workflows/build-apk.yml: a dependency bump only needs an APK rebuild
when a Capacitor package moved. An @base44/sdk patch does not touch the native shell
(the WebView loads the web bundle), so it must not trigger a build.

Usage: python3 scripts/native-deps.py <package.json> <package-lock.json>
Missing or unreadable files simply print nothing.
"""
import json
import sys

SECTIONS = ("dependencies", "devDependencies", "optionalDependencies")


def load(path):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return {}


def main(argv):
    package = load(argv[1]) if len(argv) > 1 else {}
    lock = load(argv[2]) if len(argv) > 2 else {}
    rows = set()
    for section in SECTIONS:
        for key, value in (package.get(section) or {}).items():
            if "capacitor" in key.lower():
                rows.add("pkg:%s:%s %s" % (section, key, value))
    for key, value in (lock.get("packages") or {}).items():
        if "capacitor" in key.lower():
            rows.add("lock:%s %s" % (key, (value or {}).get("version", "")))
    for row in sorted(rows):
        print(row)


if __name__ == "__main__":
    main(sys.argv)
