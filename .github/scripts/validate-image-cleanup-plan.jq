def digest:
  type == "string" and length == 71 and test("^sha256:[a-f0-9]{64}$");
if type != "object" then error("Expected an object") else . end
| if (keys | sort) !=
    ["cleanupImages", "minimumFreeMiB", "rollbackImage", "targetImage"]
  then error("Unexpected cleanup fields") else . end
| if (.targetImage | digest) and (.rollbackImage | digest)
    and (.minimumFreeMiB | type == "number" and floor == .
      and . >= 1 and . <= 999999)
    and (.cleanupImages | type == "array" and length >= 1
      and length <= 25 and all(.[]; digest)
      and (unique | length) == length)
  then . else error("Invalid cleanup plan") end
| . as $plan
| if any(.cleanupImages[];
    . == $plan.targetImage or . == $plan.rollbackImage)
  then error("Protected image in cleanup list") else . end
| {
    image: [.targetImage],
    cleanupMode: ["beforePull"],
    cleanupImages: [(.cleanupImages | join(","))],
    rollbackImage: [.rollbackImage],
    minimumFreeMiB: [(.minimumFreeMiB | tostring)]
  }
