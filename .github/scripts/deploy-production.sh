#!/bin/sh
set -eu

access=$(printf '%s' "${ACCESS_CONFIG:?Set NIGHTSCOUT_ACCESS_OPTIONS_JSON}" |
  jq -ce -f deploy/ec2/validate-nightscout-access.jq)

if ! printf '%s\n' "$MONGO_IMAGE" |
  grep -Eq '^mongo:[0-9]+\.[0-9]+(\.[0-9]+)?$'; then
  echo 'Set MONGO_IMAGE to a version tag, for example mongo:8.0.' >&2
  exit 1
fi

if ! printf '%s\n' "$TARGET_INSTANCE" | grep -Eq '^i-[a-f0-9]{17}$'; then
  echo 'Set NIGHTSCOUT_INSTANCE_ID to a valid EC2 instance ID.' >&2
  exit 1
fi
IMAGE_DIGEST=
if [ -n "$IMAGE_TAG" ]; then
  if ! printf '%s\n' "$IMAGE_TAG" |
    grep -Eq '^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$'; then
    echo 'Provide a valid ECR image tag.' >&2
    exit 1
  fi
  IMAGE_DIGEST=$(aws ecr batch-get-image \
    --repository-name "$ECR_REPOSITORY" \
    --image-ids "imageTag=$IMAGE_TAG" \
    --query 'images[0].imageId.imageDigest' --output text)
  if ! printf '%s\n' "$IMAGE_DIGEST" | grep -Eq '^sha256:[a-f0-9]{64}$'; then
    echo "No image digest found for tag $IMAGE_TAG." >&2
    exit 1
  fi
  printf 'Deploying %s (%s)\n' "$IMAGE_TAG" "$IMAGE_DIGEST"
fi

if ! settings=$(printf '%s\n%s\n' "$RUNTIME_CONFIG" "$RUNTIME_SECRET" |
  jq -cse --arg mongo "$MONGO_IMAGE" '
    def valid:
      type == "object"
      and all(.[]; type == "string"
        and (explode | all(. != 0 and . != 10 and . != 13)));
    def has_values($keys):
      . as $object | all($keys[]; ($object[.] | strings | length > 0) // false);
    def permits($keys): (keys_unsorted - $keys | length) == 0;
    if length == 2 and all(.[]; valid) then . else error("Invalid JSON") end
    | .[0] as $config | .[1] as $secret
    | ["CONNECT_LINK_UP_USERNAME", "CONNECT_LINK_UP_PASSWORD"] as $keys
    | if ($secret | permits($keys
          + ["API_SECRET", "BRIDGE_USER_NAME", "BRIDGE_PASSWORD"]))
         and ($config | permits([
           "ENABLE", "TIME_FORMAT", "DISPLAY_UNITS", "DEVICESTATUS_ADVANCED",
           "CONNECT_SOURCE", "CONNECT_LINK_UP_REGION",
           "CONNECT_LINK_UP_SENSOR_INFO", "CONNECT_LINK_UP_INTERVAL",
           "BRIDGE_SERVER", "DBSIZE_IN_MIB", "DBSIZE_MAX",
           "DBSIZE_WARN_PERCENTAGE", "DBSIZE_URGENT_PERCENTAGE"
         ]))
         and ($secret.API_SECRET | strings | length >= 12)
         and ($config.CONNECT_SOURCE != "linkup"
              or ($secret | has_values($keys)))
         and (($secret | has_values(["BRIDGE_USER_NAME"]))
              == ($secret | has_values(["BRIDGE_PASSWORD"])))
      then $config + $secret + {MONGO_IMAGE: $mongo}
      else error("Invalid Nightscout settings")
      end
  ' 2>/dev/null); then
  echo 'Check NIGHTSCOUT_RUNTIME_OPTIONS_JSON.' >&2
  echo 'Check NIGHTSCOUT_RUNTIME_JSON.' >&2
  printf '%s' "$RUNTIME_SECRET" | jq -r '
    if type == "object" then
      "Runtime secret keys: " + (keys | join(", ")),
      "Single-line string values: " + (all(.[]; type == "string"
        and (explode | all(. != 0 and . != 10 and . != 13))) | tostring),
      "Valid API_SECRET length: "
        + ((.API_SECRET | strings | length >= 12) // false | tostring),
      "LibreLinkUp credentials present: " + (all(
        .CONNECT_LINK_UP_USERNAME, .CONNECT_LINK_UP_PASSWORD;
        type == "string" and length > 0) | tostring)
    else "Runtime secret must be a JSON object." end
  ' >&2 2>/dev/null || echo 'Runtime secret is not valid JSON.' >&2
  exit 1
fi
unset RUNTIME_SECRET
settings=$(printf '%s' "$settings" |
  jq -ce --argjson access "$access" '. + {NIGHTSCOUT_ACCESS: $access}')
version=$(printf '%s' "$settings" |
  aws ssm put-parameter --name /nightscout/production/nightscout \
    --type SecureString --tier Standard --value file:///dev/stdin \
    --overwrite --query Version --output text)
unset settings

parameters=$(jq -cn --arg image "$IMAGE_DIGEST" --arg version "$version" '
  {configVersion: [$version]}
  + (if $image == "" then {} else {image: [$image]} end)')
command=$(aws ssm send-command --document-name NightscoutDeployApplication \
  --instance-ids "$TARGET_INSTANCE" --parameters "$parameters" \
  --query Command.CommandId --output text)
echo "SSM command $command"

report_image_retention() {
  prefix='^Nightscout image retention: '
  id='sha256:[a-f0-9]{64}'
  aws ssm get-command-invocation --command-id "$command" \
    --instance-id "$TARGET_INSTANCE" --query "$1" --output text 2>/dev/null |
    grep -E \
      -e "${prefix}verified current image\.$" \
      -e "${prefix}image $id is used by a container\.$" \
      -e "${prefix}image $id has ambiguous or shared references\.$" \
      -e "${prefix}Docker retained image $id\.$" \
      -e "${prefix}recorded image differs from the current container\.$" \
      -e "${prefix}the current image is missing locally\.$" \
      -e "${prefix}cannot verify the updated container\.$" \
      -e "${prefix}update is active and cleanup is incomplete\.$" \
      -e "${prefix}cleanup after the failed update was incomplete\.$" ||
    true
}

attempt=0
while [ "$attempt" -lt 170 ]; do
  status=$(aws ssm get-command-invocation --command-id "$command" \
    --instance-id "$TARGET_INSTANCE" --query Status --output text \
    2>/dev/null) || status=Pending
  case "$status" in
    Success)
      retention_report=$(report_image_retention StandardOutputContent)
      if ! printf '%s\n' "$retention_report" |
        grep -Fxq 'Nightscout image retention: verified current image.'; then
        echo 'SSM succeeded without confirming local image retention.' >&2
        exit 1
      fi
      printf '%s\n' "$retention_report"
      echo 'Nightscout deployed successfully.'
      exit 0
      ;;
    Pending|InProgress|Delayed|Cancelling) sleep 5 ;;
    *)
      report_image_retention StandardErrorContent >&2
      echo "Nightscout deployment ended with status $status." >&2
      exit 1
      ;;
  esac
  attempt=$((attempt + 1))
done
echo 'Nightscout deployment timed out.' >&2
exit 1
