const fields = new Set(["screenshot", "screenshots", "tree", "before_screenshot", "after_screenshot", "baseline_screenshot"]);

export function isArtifactReference(value: string, field: string) {
  return /^a_[0-9a-f]{16}$/.test(value) && (/(?:^|_)artifacts?(?:_ids?)?$/.test(field) || fields.has(field));
}
