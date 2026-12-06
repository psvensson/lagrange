---
audience: development
---

# Prepare the nightly offline tools bundle

Build as an unprivileged user in a disposable, secret-free Linux amd64 VM on
the target OS with the controller’s pinned Node 22.23.2 Linux amd64 executable
(ABI 127), matching local Node headers, npm, Git, curl, a C/C++ toolchain
and Python.
Keep the VM off the lab network and leave SSH agents, credential stores and
host directories unmounted. This procedure downloads public inputs. Verify
the resulting bundle independently before bringing it onto the lab network.

Use the reviewed controller commit below. The commands look for verified Node
headers beside the Node executable. If your installation stores them elsewhere,
export `NODE_HEADERS` as the absolute directory containing
`include/node/node_version.h`. npm checks the registry tarballs against the
reviewed lockfile. Native install scripts run in the VM with the local headers.

```bash
(
set -euo pipefail
umask 022
revision=6364358117ca5b9e4577fefbbd781208d0569770
fail() { printf 'Bundle preparation stopped. %s\n' "$*" >&2; exit 1; }
[[ "$(uname -s):$(uname -m)" == Linux:x86_64 ]] || fail 'Use a Linux amd64 VM.'
node_binary=$(node -p 'process.execPath')
node_binary=$(realpath -e -- "$node_binary")
node_version=$("$node_binary" -p 'process.versions.node')
[[ "$node_version" == 22.23.2 && "$("$node_binary" -p 'process.versions.modules')" == 127 ]] ||
  fail 'Build with the controller’s pinned Node 22.23.2 runtime and ABI 127.'
headers=${NODE_HEADERS:-$(dirname -- "$(dirname -- "$node_binary")")}
[[ "$headers" == /* ]] || fail 'Set NODE_HEADERS to an absolute path.'
headers=$(realpath -e -- "$headers") || fail 'The Node headers directory does not exist.'
header="$headers/include/node/node_version.h"
[[ -r "$header" && -r "$headers/include/node/node.h" ]] ||
  fail 'Install verified Node headers or set NODE_HEADERS to their installation directory.'
header_version=$(awk '
  $2 == "NODE_MAJOR_VERSION" { major = $3 }
  $2 == "NODE_MINOR_VERSION" { minor = $3 }
  $2 == "NODE_PATCH_VERSION" { patch = $3 }
  END {
    if (major == "" || minor == "" || patch == "") exit 1
    print major "." minor "." patch
  }
' "$header")
[[ "$header_version" == "$node_version" ]] ||
  fail "Node $node_version requires matching headers. Found $header_version."

build=$(mktemp -d)
build=$(realpath -e -- "$build")
mkdir "$build/home" "$build/tools"
export HOME="$build/home"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
git -c core.hooksPath=/dev/null init --template= "$build/source"
git -C "$build/source" -c core.hooksPath=/dev/null -c fetch.fsckObjects=true \
  fetch --no-tags --depth=1 https://github.com/psvensson/lagrange.git "$revision"
test "$(git -C "$build/source" rev-parse 'FETCH_HEAD^{commit}')" = "$revision"
git -C "$build/source" -c core.hooksPath=/dev/null checkout --detach "$revision"
cd "$build/source"
git show "$revision:package-lock.json" > "$build/package-lock.json"
npm_config_build_from_source=true npm_config_nodedir="$headers" \
  npm ci --userconfig=/dev/null --globalconfig=/dev/null \
  --registry=https://registry.npmjs.org/ --cache="$build/npm-cache" --no-audit --no-fund
cmp "$build/package-lock.json" package-lock.json
"$node_binary" -e 'const db = require("better-sqlite3")(":memory:"); db.prepare("SELECT 1").get(); db.close()'
"$node_binary" examples/service-data-affinity/download-movielens.js --force
fixture=data/examples/movielens-100k/u.data
printf '%s  %s\n' 06416e597f82b7342361e41163890c81036900f418ad91315590814211dca490 "$fixture" |
  sha256sum --check

fetch() {
  curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --output "$2" "$1"
}
fetch https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar \
  "$build/tools/tla2tools.jar"
fetch https://github.com/AlloyTools/org.alloytools.alloy/releases/download/v6.2.0/alloy-6.2.0-linux-amd64.tar.gz \
  "$build/alloy.tar.gz"
(
  cd "$build"
  sha256sum --check <<'DIGESTS'
05d7411488abe0abaa2a9f6c8cbb2a1cfa5003e25775b3b8e4c80999bb32f63e  tools/tla2tools.jar
5a5494a4bac6e243e471590bb44a91e25a35794a5af1ae1f332be30b9c54a9e7  alloy.tar.gz
DIGESTS
  tar --extract --gzip --file=alloy.tar.gz --directory=tools --no-same-owner
  printf '%s  %s\n' 6ca682d64b7d00d351483843ca4c58f3d2d2865ad351fdce8d56c183f7a72c69 \
    tools/alloy-6.2.0/bin/alloy | sha256sum --check
)
bundle="$build/bundle"
mkdir "$bundle"
cp "$build/package-lock.json" "$bundle/"
cp -a node_modules "$build/tools" "$bundle/"
install -D -m 0444 "$fixture" "$bundle/$fixture"
chmod -R a-w "$bundle"
printf 'Build staging directory %s\n' "$build"
)
```

The TLC SHA-256 matches the current `tla2tools.jar` download and its published
asset digest. The older SHA-1 in the release notes differs from the current
asset. The reviewer should record the asset ID and digest, verify the downloaded
bytes and explicitly approve this pinned asset before use.
[TLA+ v1.8.0 release](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0)
[TLA+ release asset metadata](https://api.github.com/repos/tlaplus/tlaplus/releases/tags/v1.8.0)

The Alloy archive and launcher pins come from
[`scripts/check-alloy-models.js`](../../scripts/check-alloy-models.js) at the
reviewed commit. Keep the whole extracted Alloy tree.
[Alloy v6.2.0 release](https://github.com/AlloyTools/org.alloytools.alloy/releases/tag/v6.2.0)

## Record and verify the bundle

In the build VM, set `BUILD` to the absolute staging directory printed above.
Save the following script as `$BUILD/bundle-manifest.sh`. It records the
contents and modes of every regular file and directory. It records each link's
mode and literal target after checking that the relative target exists inside
the bundle. Special files and multiply-linked regular files are refused.

```bash
#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
[[ $# == 1 && "$1" == /* && -d "$1" && ! -L "$1" ]]
root=$(realpath -e -- "$1")
cd "$root"
find . -print0 | sort -z | while IFS= read -r -d '' entry; do
  mode=$(stat -c '%a' -- "$entry")
  if [[ -L "$entry" ]]; then
    IFS= read -r -d '' target < <(readlink -z -- "$entry")
    [[ "$target" != /* ]]
    resolved=$(realpath -e -- "$entry")
    [[ "$resolved" == "$root/"* ]]
    printf 'link %s %q %q\n' "$mode" "$entry" "$target"
  elif [[ -f "$entry" ]]; then
    [[ "$(stat -c '%h' -- "$entry")" == 1 ]]
    digest=$(sha256sum < "$entry")
    printf 'file %s %s %q\n' "$mode" "${digest%% *}" "$entry"
  elif [[ -d "$entry" ]]; then
    printf 'directory %s %q\n' "$mode" "$entry"
  else
    printf 'Unexpected entry %q\n' "$entry" >&2
    exit 1
  fi
done
```

Run it with Bash and keep the manifest outside the bundle. This block saves the
manifest only after the scan succeeds.

```bash
(
set -euo pipefail
: "${BUILD:?Set BUILD to the printed staging directory}"
[[ "$BUILD" == /* ]]
TEMP_MANIFEST=$(mktemp "$BUILD/.bundle-manifest.XXXXXXXX")
trap 'rm -f -- "$TEMP_MANIFEST"' EXIT
bash "$BUILD/bundle-manifest.sh" "$BUILD/bundle" > "$TEMP_MANIFEST"
mv -- "$TEMP_MANIFEST" "$BUILD/bundle.manifest"
(cd "$BUILD" && sha256sum bundle-manifest.sh bundle.manifest)
)
```

Have a second operator review the exact controller SHA, target OS and ABI,
toolchain provenance, dependency and upstream artifact checks, and manifest.
The reviewer runs the scan in the isolated VM, compares the results and retains
the reviewed script, manifest, and their SHA-256 hashes in the commissioning
record. A successful hash of the staged files alone does not establish their
provenance.

Transfer the bundle without following its symlinks, preserving modes and link
targets. Stage it in an operator-controlled directory before installation. Use
the script and manifest from the trusted commissioning record. Check their
SHA-256 hashes against that record through a trusted channel before running the
script. Set `REVIEW_RECORD` to the absolute directory containing those verified
files and `TRANSFERRED_BUNDLE` to the absolute directory of the bundle. Run as
the operator who controls that staging directory.

```bash
(
set -euo pipefail
[[ "${REVIEW_RECORD:-}" == /* && "${TRANSFERRED_BUNDLE:-}" == /* ]]
actual_manifest=$(mktemp)
trap 'rm -f -- "$actual_manifest"' EXIT
bash "$REVIEW_RECORD/bundle-manifest.sh" "$TRANSFERRED_BUNDLE" > "$actual_manifest"
cmp -- "$REVIEW_RECORD/bundle.manifest" "$actual_manifest"
printf 'Verified bundle %s\n' "$TRANSFERRED_BUNDLE"
)
```

Keep the verified staging directory under operator control until installation.
Supply the verified directory as the site’s `bundle/`, or package it for digest-pinned delivery by the [controller installer](nightly-controller-install.md).

## Sealed worker root

Each worker's candidate jail mounts `usr` of the sealed worker root read-only
as its `/usr` and adds only `etc/alternatives` and `etc/java-N-openjdk`
(`scripts/lab/nightly-worker.js`). Build the root in the same disposable VM as
the bundle, on the bundle's target OS so its C library satisfies the bundle's
native modules, from the distribution archive verified against the VM's
archive keyring. It holds the base system, Git, the Java runtime, the Node
dependency toolchain and their OS configuration, and nothing else: no homes,
keys, tokens, shell history, package credentials, devices or sockets. Run as
root in the VM with `DIST` set to the target release codename and `ROOT` to an
empty absolute work directory.

```bash
(
set -euo pipefail
[[ "${ROOT:-}" == /* && -n "${DIST:-}" ]]
apt-get install -y --no-install-recommends debootstrap squashfs-tools
debootstrap --variant=minbase --arch=amd64 --include=git,default-jre-headless,python3,make,g++ \
  "$DIST" "$ROOT/tree" http://archive.ubuntu.com/ubuntu
printf 'deb http://archive.ubuntu.com/ubuntu %s main universe\n' "$DIST" "$DIST-updates" > "$ROOT/tree/etc/apt/sources.list"
printf 'deb http://security.ubuntu.com/ubuntu %s-security main universe\n' "$DIST" >> "$ROOT/tree/etc/apt/sources.list"
cp -L /etc/hosts /etc/resolv.conf "$ROOT/tree/etc/"
mount -t proc proc "$ROOT/tree/proc"
trap 'umount "$ROOT/tree/proc"' EXIT
chroot "$ROOT/tree" apt-get update
chroot "$ROOT/tree" apt-get -y --no-install-recommends dist-upgrade
umount "$ROOT/tree/proc"
trap - EXIT
mkdir -m 0755 "$ROOT/record" "$ROOT/sealed" "$ROOT/sealed/etc"
sha256sum "$ROOT"/tree/var/lib/apt/lists/*_InRelease | sed "s#$ROOT/tree##" > "$ROOT/record/inrelease.sha256"
dpkg-query --admindir="$ROOT/tree/var/lib/dpkg" -W -f '${Package}=${Version}\n' | LC_ALL=C sort > "$ROOT/record/packages.txt"
cp -a "$ROOT/tree/usr" "$ROOT/sealed/"
cp -a "$ROOT/tree/etc/alternatives" "$ROOT"/tree/etc/java-*-openjdk "$ROOT/sealed/etc/"
cd "$ROOT/sealed"
find . \( -name 'id_*' -o -name '*.pem' -o -name '*.key' -o -name authorized_keys -o -name known_hosts \
  -o -name .git-credentials -o -name .netrc -o -name .npmrc -o -name .pypirc -o -name '*_history' \
  -o -name 'auth.conf*' \) -print > "$ROOT/record/credential-names.txt"
grep -rlaE -- '-----BEGIN [A-Z ]*PRIVATE KEY-----|github_pat_|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-' . |
  LC_ALL=C sort > "$ROOT/record/credential-content.txt" || true
find . \( -type b -o -type c -o -type p -o -type s \) -print > "$ROOT/record/special-files.txt"
find . -perm /6000 -printf '%m %p\n' | LC_ALL=C sort > "$ROOT/record/setid.txt"
find . -type l -lname '/*' -printf '%p -> %l\n' | LC_ALL=C sort > "$ROOT/record/absolute-links.txt"
find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > "$ROOT/record/worker-root.files.sha256"
cd "$ROOT"
mksquashfs sealed record/worker-root.squashfs -all-root -no-xattrs -noappend -mkfs-time 0 -all-time 0 -comp xz
TZ=UTC unsquashfs -lln record/worker-root.squashfs > record/worker-root.listing
(cd record && sha256sum worker-root.squashfs > worker-root.squashfs.sha256)
)
```

Have the second bundle reviewer review `packages.txt`, `inrelease.sha256`,
`worker-root.listing`, `worker-root.files.sha256`, `setid.txt` and
`absolute-links.txt`, require `credential-names.txt`,
`credential-content.txt` and `special-files.txt` to be empty or each entry to
be justified, and retain the approved `worker-root.squashfs.sha256` in the
commissioning record. The content scan reads binary files too. A distribution
library that embeds published self-test keys, such as GnuTLS, is a hit to
justify by its exact path and package, not to remove. The listed set-ID files stay inert: the root is mounted
`nosuid` and candidates run with no new privileges.

On each worker, install the reviewed image read-only and verify it before the
isolation block, with `IMAGE` set to the transferred image, `APPROVED` to its
approved SHA-256 and `FILES_SHA256` to the reviewed `worker-root.files.sha256`.
Use the printed directory as `SEALED_WORKER_ROOT` and persist the mount.

```bash
(
set -euo pipefail
[[ "${IMAGE:-}" == /* && "${APPROVED:-}" =~ ^[0-9a-f]{64}$ && "${FILES_SHA256:-}" == /* ]]
[[ "$(sha256sum < "$IMAGE" | cut -d' ' -f1)" == "$APPROVED" ]]
grep -qw squashfs /proc/filesystems
sealed=/var/lib/lagrange-nightly-sealed
sudo install -d -o root -g root -m 0755 "$sealed" "$sealed/root"
sudo install -o root -g root -m 0444 "$IMAGE" "$sealed/worker-root-${APPROVED:0:12}.squashfs"
sudo mount -t squashfs -o ro,nosuid,nodev,loop "$sealed/worker-root-${APPROVED:0:12}.squashfs" "$sealed/root"
findmnt -n -o FSTYPE,OPTIONS "$sealed/root"
! sudo touch "$sealed/root/.write-probe" 2>/dev/null
[[ "$(stat -c '%u %a' "$sealed/root" "$sealed/root/usr" | sort -u)" == "0 755" ]]
[[ "$(cd "$sealed/root" && sudo find . -type f -print0 | LC_ALL=C sort -z | sudo xargs -0 sha256sum | sha256sum)" == \
   "$(sha256sum < "$FILES_SHA256")" ]]
printf 'Sealed worker root %s\n' "$sealed/root"
)
```

