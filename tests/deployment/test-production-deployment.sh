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
  'ssm get-command-invocation')
    case " $* " in
      *' --query Status '*) printf '%s\n' "$MOCK_STATUS" ;;
      *' --query StandardOutputContent '*)
        if [ "$MOCK_REPORT" = true ]; then
          echo 'Nightscout image retention: verified current image.'
        fi
        ;;
      *' --query StandardErrorContent '*)
        echo "Nightscout image retention: image $MOCK_DIGEST" \
          'is used by a container.'
        echo 'Unrelated private host output'
        ;;
      *) exit 91 ;;
    esac
    ;;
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
MOCK_STATUS=Success
MOCK_REPORT=true
export PATH TEST_WORK MONGO_IMAGE TARGET_INSTANCE ECR_REPOSITORY
export ACCESS_CONFIG RUNTIME_CONFIG RUNTIME_SECRET IMAGE_TAG MOCK_DIGEST
export MOCK_STATUS MOCK_REPORT

run_deploy() {
  rm -f "$workspace/calls" "$workspace/parameters"
  (cd "$repository"; sh .github/scripts/deploy-production.sh) \
    > "$workspace/output" 2>&1
}

run_deploy
jq -e --arg target "$MOCK_DIGEST" '. == {image:[$target],configVersion:["7"]}' \
  "$workspace/parameters" >/dev/null
grep -Fxq 'ecr batch-get-image' "$workspace/calls"
grep -Fxq 'Nightscout image retention: verified current image.' \
  "$workspace/output"

IMAGE_TAG=
run_deploy
jq -e '. == {configVersion:["7"]}' "$workspace/parameters" >/dev/null
if grep -q '^ecr ' "$workspace/calls"; then exit 1; fi

MOCK_REPORT=false
if run_deploy; then exit 1; fi
grep -Fxq 'SSM succeeded without confirming local image retention.' \
  "$workspace/output"
MOCK_REPORT=true

IMAGE_TAG=fixture-release
MOCK_STATUS=Failed
if run_deploy; then exit 1; fi
grep -Fxq \
  "Nightscout image retention: image $MOCK_DIGEST is used by a container." \
  "$workspace/output"
if grep -Fq 'Unrelated private host output' "$workspace/output"; then exit 1; fi

IMAGE_TAG='invalid tag'
if run_deploy; then exit 1; fi
[ ! -e "$workspace/calls" ]
printf 'Nightscout production deployment checks passed.\n'
