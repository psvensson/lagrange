/**
 * Shared strict `gcloud` stand-in fixture for offline tests of
 * `docs/benchmarks/cloud/provision-gcp.sh`.
 *
 * Faithfully reproduces real `gcloud --filter` parsing by rejecting unquoted
 * alternation/grouping (`(`, `)`, `|`), and models Compute Engine instances,
 * persistent disks (including boot-disk auto-delete and orphaned disks),
 * firewall rules, `describe` 404-not-found vs API errors, sticky resources,
 * and partial creation failures. Zero live cloud calls.
 */
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_ACCOUNT = 'bench-operator@example.iam.gserviceaccount.com';

function buildStrictGcloudMockScript({account = DEFAULT_ACCOUNT} = {}) {
  return `#!/bin/sh
S="$GCLOUD_STATE"
echo "gcloud $*" >> "$S/log"

apply_strict_filter() {
  dir="$1"
  filter_expr="$2"
  if [ -z "$filter_expr" ]; then
    ls "$dir"
    return 0
  fi
  case "$filter_expr" in
    name~*)
      raw="\${filter_expr#name~}"
      case "$raw" in
        \\"*\\")
          pattern="\${raw#\\"}"
          pattern="\${pattern%\\"}"
          ls "$dir" | grep -E "$pattern" || true
          return 0 ;;
        *)
          # Reproduce real gcloud filter parsing: unquoted (, ), | are logical
          # filter operators, NOT regex syntax, causing silent empty results.
          case "$raw" in
            *'('*|*')'*|*'|'*)
              echo "unquoted-filter:$filter_expr" >> "$S/unquoted-filters"
              return 0 ;;
          esac
          ls "$dir" | grep -E "$raw" || true
          return 0 ;;
      esac ;;
    name=*)
      raw="\${filter_expr#name=}"
      case "$raw" in
        \\"*\\")
          exact="\${raw#\\"}"
          exact="\${exact%\\"}"
          ls "$dir" | grep -Fx "$exact" || true
          return 0 ;;
        *)
          case "$raw" in
            *'('*|*')'*|*'|'*)
              echo "unquoted-filter:$filter_expr" >> "$S/unquoted-filters"
              return 0 ;;
          esac
          ls "$dir" | grep -Fx "$raw" || true
          return 0 ;;
      esac ;;
    *)
      ls "$dir"
      return 0 ;;
  esac
}

extract_filter() {
  for a in "$@"; do
    case "$a" in
      --filter=*)
        printf '%s' "\${a#--filter=}"
        return 0 ;;
    esac
  done
}

extract_project() {
  for a in "$@"; do
    case "$a" in
      --project=*)
        printf '%s' "\${a#--project=}"
        return 0 ;;
    esac
  done
}

case "$1 $2 $3" in
  "config get-value account")
    [ -e "$S/no-account" ] || echo "${account}"
    exit 0 ;;
  "config get-value project")
    echo "probed-project"
    exit 0 ;;
  "compute images describe")
    name="$4"
    proj="$(extract_project "$@")"
    if [ -e "$S/fail-image-describe" ] || [ -e "$S/fail-image-describe-$name" ]; then
      echo "ERROR: (gcloud.compute.images.describe) API 503 service unavailable" >&2
      exit 1
    fi
    if [ -f "$S/images/\${proj}__\${name}.json" ]; then
      cat "$S/images/\${proj}__\${name}.json"
      exit 0
    fi
    if [ -f "$S/images/\${name}.json" ]; then
      cat "$S/images/\${name}.json"
      exit 0
    fi
    echo "ERROR: (gcloud.compute.images.describe) Could not fetch resource:" >&2
    echo " - The resource 'projects/\${proj}/global/images/\${name}' was not found" >&2
    exit 1 ;;
  "compute images describe-from-family")
    fam="$4"
    proj="$(extract_project "$@")"
    if [ -e "$S/fail-image-describe" ] || [ -e "$S/fail-image-family-$fam" ]; then
      echo "ERROR: (gcloud.compute.images.describe-from-family) API 503 service unavailable" >&2
      exit 1
    fi
    target=""
    if [ -f "$S/image-families/\${proj}__\${fam}" ]; then
      target="$(cat "$S/image-families/\${proj}__\${fam}")"
    elif [ -f "$S/image-families/\${fam}" ]; then
      target="$(cat "$S/image-families/\${fam}")"
    fi
    if [ -n "$target" ]; then
      if [ -f "$S/images/\${proj}__\${target}.json" ]; then
        cat "$S/images/\${proj}__\${target}.json"
        exit 0
      fi
      if [ -f "$S/images/\${target}.json" ]; then
        cat "$S/images/\${target}.json"
        exit 0
      fi
    fi
    case "$*" in
      *--format=json*)
        echo "ERROR: (gcloud.compute.images.describe-from-family) Could not fetch resource:" >&2
        echo " - The resource 'projects/\${proj}/global/images/family/\${fam}' was not found" >&2
        exit 1 ;;
    esac
    echo "lagrange-distributed-harness-v1"
    exit 0 ;;
  "compute instances create")
    shift 3
    printf '%s\\0' "$@" > "$S/create-argv"
    lifetime=""
    img_name=""
    img_project=""
    for a in "$@"; do
      case "$a" in
        --max-run-duration=*|--termination-time=*|--instance-termination-action=*|--*boot-disk-auto-delete)
          lifetime="$lifetime $a" ;;
        --image=*)
          img_name="\${a#--image=}" ;;
        --image-project=*)
          img_project="\${a#--image-project=}" ;;
      esac
    done
    count=0
    for a in "$@"; do
      case "$a" in
        --metadata-from-file=startup-script=*)
          cp "\${a#--metadata-from-file=startup-script=}" "$S/startup-script" ;;
        --*) ;;
        *)
          count=$((count + 1))
          if [ -e "$S/fail-create-after-2" ] && [ "$count" -gt 2 ]; then
            echo "ERROR: zonal stockout on $a" >&2
            exit 1
          fi
          printf '%s' "$lifetime" > "$S/instances/$a"
          printf 'boot-disk' > "$S/disks/$a"
          if [ -n "$img_name" ]; then
            mkdir -p "$S/disk-meta"
            printf '%s|%s\\n' "$img_project" "$img_name" > "$S/disk-meta/$a"
          fi
          if [ -e "$S/extra-disk-$a" ]; then
            extra_disk="$(cat "$S/extra-disk-$a" 2>/dev/null || true)"
            if [ -n "$extra_disk" ]; then
              printf 'extra-disk' > "$S/disks/$extra_disk"
            fi
          fi ;;
      esac
    done
    exit 0 ;;
  "compute instances list")
    [ -e "$S/fail-list" ] && { echo "ERROR: (gcloud.compute.instances.list) unavailable" >&2; exit 1; }
    if [ -e "$S/fail-list-after-delete" ] && [ -e "$S/had-delete" ]; then
      echo "ERROR: (gcloud.compute.instances.list) post-delete verification unavailable" >&2
      exit 1
    fi
    filter_expr="$(extract_filter "$@")"
    apply_strict_filter "$S/instances" "$filter_expr"
    exit 0 ;;
  "compute instances delete")
    name="$4"
    : > "$S/had-delete"
    [ -e "$S/fail-delete-$name" ] && { echo "ERROR: could not delete $name" >&2; exit 1; }
    if [ ! -e "$S/sticky-$name" ]; then
      rm -f "$S/instances/$name"
      if [ ! -e "$S/orphan-disk-$name" ]; then
        rm -f "$S/disks/$name"
      fi
    fi
    exit 0 ;;
  "compute instances describe")
    name="$4"
    if [ -e "$S/fail-describe" ] || [ -e "$S/fail-describe-instance-$name" ]; then
      echo "ERROR: (gcloud.compute.instances.describe) API 503 service unavailable" >&2
      exit 1
    fi
    if [ ! -e "$S/instances/$name" ]; then
      echo "ERROR: (gcloud.compute.instances.describe) Could not fetch resource:" >&2
      echo " - The resource 'projects/bench-project/zones/us-central1-a/instances/$name' was not found" >&2
      exit 1
    fi
    case "$*" in
      *--format=json*)
        ordinal="\${name##*-}"
        reported_name="$name"
        if [ -e "$S/foreign-readback-$name" ]; then
          cat "$S/foreign-readback-$name"
          printf '\\n'
          exit 0
        fi
        if [ -e "$S/wrong-name-$name" ]; then
          reported_name="wrong-$name"
        fi
        in_ip="10.128.0.\${ordinal}"
        if [ -e "$S/no-internal-$name" ]; then
          in_ip=""
        fi
        if [ -e "$S/no-external-$name" ]; then
          access_cfg='[]'
        else
          access_cfg="[{\\"natIP\\":\\"34.0.0.\${ordinal}\\"}]"
        fi
        if [ -n "$in_ip" ]; then
          net_json="[{\\"networkIP\\":\\"$in_ip\\",\\"accessConfigs\\":$access_cfg}]"
        else
          net_json="[{\\"accessConfigs\\":$access_cfg}]"
        fi
        if [ -e "$S/bad-readback" ]; then
          printf '{"name":"%s","scheduling":{"maxRunDuration":{"seconds":"3600"},"instanceTerminationAction":"STOP"},"disks":[{"boot":true,"autoDelete":false,"source":"https://www.googleapis.com/compute/v1/projects/bench-project/zones/us-central1-a/disks/%s"}],"networkInterfaces":%s}\\n' "$reported_name" "$name" "$net_json"
        else
          lifetime="$(cat "$S/instances/$name" 2>/dev/null || true)"
          secs="$(printf '%s\\n' "$lifetime" | tr ' ' '\\n' | sed -n 's/^--max-run-duration=\\([0-9]*\\)s$/\\1/p')"
          action="$(printf '%s\\n' "$lifetime" | tr ' ' '\\n' | sed -n 's/^--instance-termination-action=\\(.*\\)$/\\1/p')"
          auto_del="false"
          case "$lifetime" in
            *--boot-disk-auto-delete*) auto_del="true" ;;
          esac
          disks_json="[{\\"boot\\":true,\\"autoDelete\\":$auto_del,\\"source\\":\\"https://www.googleapis.com/compute/v1/projects/bench-project/zones/us-central1-a/disks/$name\\"}]"
          if [ -e "$S/extra-disk-$name" ]; then
            extra_disk="$(cat "$S/extra-disk-$name" 2>/dev/null || true)"
            if [ -n "$extra_disk" ]; then
              disks_json="[{\\"boot\\":true,\\"autoDelete\\":$auto_del,\\"source\\":\\"https://www.googleapis.com/compute/v1/projects/bench-project/zones/us-central1-a/disks/$name\\"},{\\"boot\\":false,\\"autoDelete\\":false,\\"source\\":\\"https://www.googleapis.com/compute/v1/projects/bench-project/zones/us-central1-a/disks/$extra_disk\\"}]"
            fi
          fi
          printf '{"name":"%s","scheduling":{"maxRunDuration":{"seconds":"%s"},"instanceTerminationAction":"%s"},"disks":%s,"networkInterfaces":%s}\\n' \
            "$reported_name" "$secs" "$action" "$disks_json" "$net_json"
        fi ;;
      *natIP*) [ -e "$S/no-external-$name" ] || echo "34.0.0.\${name##*-}" ;;
      *networkIP*) echo "10.128.0.\${name##*-}" ;;
      *) echo "$name" ;;
    esac
    exit 0 ;;
  "compute disks list")
    [ -e "$S/fail-disk-list" ] && { echo "ERROR: (gcloud.compute.disks.list) unavailable" >&2; exit 1; }
    filter_expr="$(extract_filter "$@")"
    apply_strict_filter "$S/disks" "$filter_expr"
    exit 0 ;;
  "compute disks delete")
    name="$4"
    : > "$S/had-delete"
    [ -e "$S/fail-delete-disk-$name" ] && { echo "ERROR: could not delete disk $name" >&2; exit 1; }
    [ -e "$S/sticky-disk-$name" ] || rm -f "$S/disks/$name"
    exit 0 ;;
  "compute disks describe")
    name="$4"
    if [ -e "$S/fail-describe" ] || [ -e "$S/fail-describe-disk-$name" ]; then
      echo "ERROR: (gcloud.compute.disks.describe) API 503 service unavailable" >&2
      exit 1
    fi
    if [ ! -e "$S/disks/$name" ]; then
      echo "ERROR: (gcloud.compute.disks.describe) Could not fetch resource:" >&2
      echo " - The resource 'projects/bench-project/zones/us-central1-a/disks/$name' was not found" >&2
      exit 1
    fi
    case "$*" in
      *--format=json*)
        if [ -e "$S/bad-disk-readback-$name" ]; then
          cat "$S/bad-disk-readback-$name"
          printf '\\n'
          exit 0
        fi
        if [ -f "$S/disk-meta/$name" ]; then
          meta="$(cat "$S/disk-meta/$name")"
          img_proj="\${meta%%|*}"
          img_name="\${meta#*|}"
          img_file=""
          if [ -f "$S/images/\${img_proj}__\${img_name}.json" ]; then
            img_file="$S/images/\${img_proj}__\${img_name}.json"
          elif [ -f "$S/images/\${img_name}.json" ]; then
            img_file="$S/images/\${img_name}.json"
          fi
          img_id=""
          if [ -n "$img_file" ]; then
            img_id="$(sed -n 's/.*"id"[[:space:]]*:[[:space:]]*"\\([0-9]*\\)".*/\\1/p' "$img_file")"
          fi
          printf '{"name":"%s","sourceImage":"https://www.googleapis.com/compute/v1/projects/%s/global/images/%s","sourceImageId":"%s"}\\n' \
            "$name" "$img_proj" "$img_name" "$img_id"
        else
          printf '{"name":"%s"}\\n' "$name"
        fi ;;
      *) echo "$name" ;;
    esac
    exit 0 ;;
  "compute firewall-rules list")
    [ -e "$S/fail-firewall-list" ] && { echo "ERROR: firewall list unavailable" >&2; exit 1; }
    filter_expr="$(extract_filter "$@")"
    apply_strict_filter "$S/firewall" "$filter_expr"
    exit 0 ;;
  "compute firewall-rules create")
    name="$4"; shift 4; net=""; src=""; dst=""; allow=""
    for a in "$@"; do
      case "$a" in
        --network=*) net="\${a#--network=}" ;;
        --source-tags=*) src="\${a#--source-tags=}" ;;
        --target-tags=*) dst="\${a#--target-tags=}" ;;
        --allow=*) allow="\${a#--allow=}" ;;
      esac
    done
    printf '%s;%s;%s;%s' "$net" "$src" "$dst" "$allow" > "$S/firewall/$name"
    exit 0 ;;
  "compute firewall-rules delete")
    name="$4"
    : > "$S/had-delete"
    [ -e "$S/fail-firewall-delete" ] && { echo "ERROR: could not delete firewall rule" >&2; exit 1; }
    [ -e "$S/sticky-firewall" ] || [ -e "$S/sticky-firewall-$name" ] || rm -f "$S/firewall/$name"
    exit 0 ;;
  "compute firewall-rules describe")
    name="$4"
    if [ -e "$S/fail-describe" ] || [ -e "$S/fail-describe-firewall" ] || [ -e "$S/fail-describe-firewall-$name" ]; then
      echo "ERROR: (gcloud.compute.firewall-rules.describe) API 503 service unavailable" >&2
      exit 1
    fi
    if [ ! -e "$S/firewall/$name" ]; then
      echo "ERROR: (gcloud.compute.firewall-rules.describe) Could not fetch resource:" >&2
      echo " - The resource 'projects/bench-project/global/firewalls/$name' was not found" >&2
      exit 1
    fi
    echo "$name"
    exit 0 ;;
esac
echo "gcloud stand-in: unscripted: $*" >&2
exit 3
`;
}

function writeStateFlag(stateDir, flag) {
  if (Array.isArray(flag)) {
    fs.writeFileSync(path.join(stateDir, flag[0]), String(flag[1] ?? ''));
    return;
  }
  fs.writeFileSync(path.join(stateDir, flag), '');
}

function seedNamedFiles(targetDir, names, content) {
  for (const name of names) {
    fs.writeFileSync(path.join(targetDir, name), content);
  }
}

function seedKeyValueFiles(targetDir, entries) {
  for (const [key, value] of Object.entries(entries)) {
    fs.writeFileSync(path.join(targetDir, key), String(value));
  }
}

function seedImageFiles(imagesDir, images) {
  for (const [name, descriptor] of Object.entries(images)) {
    const fileKey = descriptor?.project ? `${descriptor.project}__${name}` : name;
    fs.writeFileSync(path.join(imagesDir, `${fileKey}.json`), JSON.stringify(descriptor));
  }
}

function seedGcloudState(stateDir, {
  instances = [],
  disks = [],
  firewall = {},
  flags = [],
  images = {},
  imageFamilies = {},
} = {}) {
  for (const sub of [
    stateDir,
    path.join(stateDir, 'instances'),
    path.join(stateDir, 'disks'),
    path.join(stateDir, 'firewall'),
    path.join(stateDir, 'images'),
    path.join(stateDir, 'image-families'),
  ]) {
    fs.mkdirSync(sub, {recursive: true});
  }
  seedNamedFiles(path.join(stateDir, 'instances'), instances, '');
  seedNamedFiles(path.join(stateDir, 'disks'), disks, 'seeded-disk');
  seedKeyValueFiles(path.join(stateDir, 'firewall'), firewall);
  seedImageFiles(path.join(stateDir, 'images'), images);
  seedKeyValueFiles(path.join(stateDir, 'image-families'), imageFamilies);
  for (const flag of flags) {
    writeStateFlag(stateDir, flag);
  }
}

export {
  buildStrictGcloudMockScript,
  seedGcloudState,
};
