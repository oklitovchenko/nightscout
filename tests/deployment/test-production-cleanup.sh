#!/bin/sh
set -eu

repository=$(CDPATH= cd "$(dirname "$0")/../.." && pwd)
workspace=$(mktemp -d)
trap 'rm -rf "$workspace"' 0
mkdir "$workspace/bin"
cat > "$workspace/bin/aws" <<'MOCK'
#!/bin/sh
set -eu
printf '%s %s\n' "$1" "$2" >> "$TEST_WORK/calls"
case "$1 $2" in
  'ecr batch-get-image') printf '%s\n' "$MOCK_DIGEST" ;;
  'ssm put-parameter') cat >/dev/null; printf '7\n' ;;
  'ssm send-command')
    shift 2
    while [ "$#" -gt 0 ]; do
      if [ "$1" = --parameters ]; then
        printf '%s\n' "$2" > "$TEST_WORK/parameters"
        break
      fi
      shift
    done
    printf 'fixture-command\n'
    ;;
  'ssm get-command-invocation') printf 'Success\n' ;;
  *) exit 90 ;;
esac
MOCK
chmod +x "$workspace/bin/aws"
PATH="$workspace/bin:$PATH"
TEST_WORK=$workspace
MONGO_IMAGE=mongo:8.0
TARGET_INSTANCE=i-00000000000000000
ECR_REPOSITORY=fixture/nightscout
ACCESS_CONFIG='{"roles":[],"subjects":[]}'
RUNTIME_CONFIG='{}'
RUNTIME_SECRET='{"API_SECRET":"fixture-secret-1234"}'
IMAGE_TAG=fixture-release
MOCK_DIGEST="sha256:$(printf '%064d' 1)"
rollback="sha256:$(printf '%064d' 2)"
old="sha256:$(printf '%064d' 3)"
other="sha256:$(printf '%064d' 4)"
plan=$(jq -cn --arg target "$MOCK_DIGEST" --arg rollback "$rollback" \
  --arg old "$old" --arg other "$other" '{targetImage:$target,
  rollbackImage:$rollback,cleanupImages:[$old,$other],minimumFreeMiB:1024}')
export PATH TEST_WORK MONGO_IMAGE TARGET_INSTANCE ECR_REPOSITORY
export ACCESS_CONFIG RUNTIME_CONFIG RUNTIME_SECRET IMAGE_TAG MOCK_DIGEST

run_deploy() {
  rm -f "$workspace/calls" "$workspace/parameters"
  (cd "$repository"; sh .github/scripts/deploy-production.sh) \
    > "$workspace/output" 2>&1
}
reject() {
  if run_deploy; then
    echo "Unexpected success: $1" >&2
    exit 1
  fi
  if [ -f "$workspace/calls" ] &&
    grep -Eq '^ssm (put-parameter|send-command)$' "$workspace/calls"; then
    echo "Production mutation before rejecting: $1" >&2
    exit 1
  fi
}
IMAGE_CLEANUP_PLAN=$plan
export IMAGE_CLEANUP_PLAN
run_deploy
jq -e --arg target "$MOCK_DIGEST" --arg rollback "$rollback" \
  --arg candidates "$old,$other" '. == {image:[$target],configVersion:["7"],
  cleanupMode:["beforePull"],cleanupImages:[$candidates],
  rollbackImage:[$rollback],minimumFreeMiB:["1024"]}' \
  "$workspace/parameters" >/dev/null
[ "$(wc -l < "$workspace/calls" | tr -d ' ')" = 4 ]
for filter in \
  'del(.targetImage)' '.extra=true' '.targetImage="latest"' \
  '.targetImage += ([10]|implode)' '.rollbackImage=null' '.cleanupImages=[]' \
  '.cleanupImages=[.targetImage]' '.cleanupImages=[.rollbackImage]' \
  '.cleanupImages=[.cleanupImages[0],.cleanupImages[0]]' \
  '.cleanupImages=[7]' '.cleanupImages="image"' \
  '.minimumFreeMiB=0' '.minimumFreeMiB=-1' '.minimumFreeMiB=1.5' \
  '.minimumFreeMiB="1024"' '.minimumFreeMiB=1000000'; do
  IMAGE_CLEANUP_PLAN=$(printf '%s' "$plan" | jq -c "$filter")
  reject "$filter"
done
for invalid in null '[]' '{broken' "$plan$plan"; do
  IMAGE_CLEANUP_PLAN=$invalid
  reject 'invalid JSON document'
done
IMAGE_CLEANUP_PLAN=$(printf '%s' "$plan" | jq -c '
  .cleanupImages=[range(10;36)|"sha256:"+("0"*64+tostring)[-64:]]')
reject '26 unique candidates'
IMAGE_CLEANUP_PLAN=$(printf '%s' "$plan" | jq -c '
  .cleanupImages=[range(10;35)|"sha256:"+("0"*64+tostring)[-64:]]')
run_deploy
jq -e '.cleanupImages[0] | split(",") | length == 25' \
  "$workspace/parameters" >/dev/null
IMAGE_CLEANUP_PLAN=$plan
MOCK_DIGEST=$other
reject 'changed image tag target'
MOCK_DIGEST="sha256:$(printf '%064d' 1)"
IMAGE_TAG=
reject 'cleanup with implicit running image'
IMAGE_TAG=fixture-release
IMAGE_CLEANUP_PLAN=
run_deploy
jq -e --arg target "$MOCK_DIGEST" \
  '. == {image:[$target],configVersion:["7"]}' \
  "$workspace/parameters" >/dev/null
IMAGE_TAG=
run_deploy
jq -e '. == {configVersion:["7"]}' "$workspace/parameters" >/dev/null
for minimum in 1 999999; do
  IMAGE_TAG=fixture-release
  IMAGE_CLEANUP_PLAN=$(printf '%s' "$plan" |
    jq -c --argjson minimum "$minimum" '.minimumFreeMiB=$minimum')
  run_deploy
  jq -e --arg minimum "$minimum" '.minimumFreeMiB == [$minimum]' \
    "$workspace/parameters" >/dev/null
done
printf 'Reviewed cleanup deployment checks passed.\n'
