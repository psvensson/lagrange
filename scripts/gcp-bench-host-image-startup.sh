#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

readonly node_version='v22.23.2'
readonly node_tarball_name="node-${node_version}-linux-x64.tar.xz"
readonly node_url="https://nodejs.org/dist/${node_version}/${node_tarball_name}"
readonly node_sha256='d60acfe00a2932254bb0ad20e01b0d74397a0875595de719654b214f4b03f307'
readonly image_manifest_path='/etc/lagrange-bench-host-image.json'
readonly metadata_attr_base='http://metadata.google.internal/computeMetadata/v1/instance/attributes'

work_dir="$(mktemp -d)"
cleanup_work_dir() {
  rm -rf "${work_dir}"
}
trap cleanup_work_dir EXIT

apt_run() {
  local deadline=$((SECONDS + 240))
  while true; do
    local remaining=$((deadline - SECONDS))
    if [ "${remaining}" -le 0 ]; then
      remaining=1
    fi
    if apt-get -o "DPkg::Lock::Timeout=${remaining}" -o Acquire::Retries=3 "$@"; then
      return 0
    fi
    if [ "${SECONDS}" -ge "${deadline}" ]; then
      return 1
    fi
    sleep 5
  done
}

read_metadata_attr() {
  local attr="$1"
  local value
  value="$(curl -fsSL -H 'Metadata-Flavor: Google' "${metadata_attr_base}/${attr}")"
  if [ -z "${value}" ]; then
    echo "Required GCE metadata attribute ${attr} is empty" >&2
    exit 1
  fi
  printf '%s' "${value}"
}

apt_run update -y
apt_run install -y \
  docker.io \
  git \
  curl \
  ca-certificates \
  iputils-ping \
  iproute2 \
  xz-utils \
  build-essential \
  python3

node_tarball="${work_dir}/${node_tarball_name}"
curl -fsSL --retry 3 --retry-delay 5 --connect-timeout 30 --max-time 300 \
  -o "${node_tarball}" "${node_url}"
printf '%s  %s\n' "${node_sha256}" "${node_tarball}" | sha256sum -c -
tar -xJf "${node_tarball}" -C /usr/local --strip-components=1 --no-same-owner
rm -f "${node_tarball}" /usr/local/CHANGELOG.md /usr/local/LICENSE /usr/local/README.md

# Verify every required benchmark tool resolves on the standard system PATH
# (matching docs/benchmarks/cloud/provision-gcp.sh prepared-host verification).
readonly std_path='/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
for req_tool in docker git node npm curl tar ip tc ping awk; do
  if ! env -i PATH="${std_path}" sh -c 'command -v "$1" >/dev/null 2>&1' _ "${req_tool}"; then
    echo "Required benchmark tool missing from default PATH: ${req_tool}" >&2
    exit 1
  fi
done

observed_node_version="$(env -i PATH="${std_path}" node --version)"
if [ "${observed_node_version}" != "${node_version}" ]; then
  echo "Unexpected Node.js version: expected ${node_version}, got ${observed_node_version}" >&2
  exit 1
fi
observed_npm_version="$(env -i PATH="${std_path}" npm --version)"
if [ -z "${observed_npm_version}" ]; then
  echo 'npm --version returned empty output' >&2
  exit 1
fi

source_image="$(read_metadata_attr 'source-image')"
source_image_id="$(read_metadata_attr 'source-image-id')"
recipe_sha256="$(read_metadata_attr 'recipe-sha256')"
recipe_commit="$(read_metadata_attr 'recipe-commit')"

observed_kernel="$(uname -r)"
observed_arch="$(uname -m)"
observed_docker="$(docker --version)"
observed_git="$(git --version)"
observed_curl="$(curl --version)"
observed_curl="${observed_curl%%$'\n'*}"
observed_python3="$(python3 --version)"
observed_gcc="$(gcc --version)"
observed_gcc="${observed_gcc%%$'\n'*}"

SOURCE_IMAGE="${source_image}" \
SOURCE_IMAGE_ID="${source_image_id}" \
RECIPE_SHA256="${recipe_sha256}" \
RECIPE_COMMIT="${recipe_commit}" \
OBSERVED_KERNEL="${observed_kernel}" \
OBSERVED_ARCH="${observed_arch}" \
OBSERVED_DOCKER="${observed_docker}" \
OBSERVED_GIT="${observed_git}" \
OBSERVED_NODE="${observed_node_version}" \
OBSERVED_NPM="${observed_npm_version}" \
OBSERVED_CURL="${observed_curl}" \
OBSERVED_PYTHON3="${observed_python3}" \
OBSERVED_GCC="${observed_gcc}" \
IMAGE_MANIFEST_PATH="${image_manifest_path}" \
python3 - <<'PY'
import json
import os

os_release = {}
with open('/etc/os-release', 'r', encoding='utf-8') as handle:
    for raw_line in handle:
        line = raw_line.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        key, value = line.split('=', 1)
        os_release[key] = value.strip().strip('"').strip("'")

os_pretty_name = os_release.get('PRETTY_NAME', '').strip()
ubuntu_version = os_release.get('VERSION_ID', '').strip()
if not os_pretty_name or not ubuntu_version:
    raise SystemExit('Failed to read PRETTY_NAME and VERSION_ID from /etc/os-release')

manifest = {
    'schema': 'lagrange-bench-host-image/v1',
    'sourceImage': os.environ['SOURCE_IMAGE'],
    'sourceImageId': os.environ['SOURCE_IMAGE_ID'],
    'recipeSha256': os.environ['RECIPE_SHA256'],
    'recipeCommit': os.environ['RECIPE_COMMIT'],
    'osPrettyName': os_pretty_name,
    'ubuntuVersion': ubuntu_version,
    'kernelRelease': os.environ['OBSERVED_KERNEL'],
    'architecture': os.environ['OBSERVED_ARCH'],
    'tools': {
        'docker': os.environ['OBSERVED_DOCKER'],
        'git': os.environ['OBSERVED_GIT'],
        'node': os.environ['OBSERVED_NODE'],
        'npm': os.environ['OBSERVED_NPM'],
        'curl': os.environ['OBSERVED_CURL'],
        'python3': os.environ['OBSERVED_PYTHON3'],
        'gcc': os.environ['OBSERVED_GCC'],
    },
}

output_path = os.environ['IMAGE_MANIFEST_PATH']
with open(output_path, 'w', encoding='utf-8') as handle:
    json.dump(manifest, handle, indent=2, sort_keys=False)
    handle.write('\n')
PY
chmod 0444 "${image_manifest_path}"

# Wait for cloud-init to finish before generalizing the image so it does not
# race with cleanup or leave builder-instance state baked into the boot disk.
if command -v cloud-init >/dev/null 2>&1; then
  cloud-init status --wait || true
fi

# Enable Docker for cloned VMs while keeping its socket restricted (no blanket
# group grant, no world-writable socket, no remote TCP listener), and stop the
# daemon cleanly before capturing the boot disk.
systemctl enable docker.service
systemctl stop docker.service docker.socket || true

# Remove any container registry auth, TLS state, or per-host Docker engine ID.
rm -rf /root/.docker /home/*/.docker /etc/docker/tls /etc/docker/key.json /var/lib/docker/engine-id

# Stop GCP guest agents WITHOUT disabling them so they cannot repopulate
# metadata/SSH state during scrubbing while cloned VMs keep guest services active.
systemctl stop google-guest-agent.service google-osconfig-agent.service || true

# Clean package caches before imaging.
apt-get clean
rm -rf /var/cache/apt/archives/* /var/lib/apt/lists/*

# Generalize cloud-init and scrub instance identity / SSH credentials so each
# clone runs fresh first-boot initialization (new machine-id and SSH host keys).
if command -v cloud-init >/dev/null 2>&1; then
  cloud-init clean --logs --seed
fi
rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub
find /home /root -path '*/.ssh/authorized_keys' -type f -delete
rm -rf /var/lib/google/*
truncate -s 0 /etc/machine-id
rm -f /var/lib/dbus/machine-id
ln -sf /etc/machine-id /var/lib/dbus/machine-id

# Remove builder temp files without disturbing active systemd private mounts.
rm -rf "${work_dir}"
find /tmp /var/tmp -mindepth 1 -maxdepth 1 ! -name 'systemd-private-*' -exec rm -rf -- {} +

sync
printf '%s\n' 'LAGRANGE_GCP_BENCH_HOST_IMAGE_READY' | tee /dev/ttyS0
