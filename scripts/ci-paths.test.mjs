import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

const pythonCheck = `
import json
import sys
from unittest.mock import patch

sys.path.insert(0, "scripts")
import blood_release as release

patterns = release.read_ci_paths()
assert release.BRANCH == "main"
assert release.matches_github_paths("packages/core/src/index.ts", patterns)
assert release.matches_github_paths("apps/site/src/App.tsx", patterns)
assert release.matches_github_paths("apps/docs/styles/docs.css", patterns)
assert release.matches_github_paths("bindings/python/README.md", patterns)
assert release.matches_github_paths("core/package.blood", patterns)
assert release.matches_github_paths("docs/BLOOD.md", patterns)
assert not release.matches_github_paths("docs/BLOOD-NUGET.md", patterns)
assert not release.matches_github_paths("docs/BLOOD-RELEASE.md", patterns)
assert not release.matches_github_paths("core/decimal.blood", patterns)
assert not release.matches_github_paths("scripts/blood_release.py", patterns)
assert not release.matches_github_paths(".github/workflows/blood-native.yml", patterns)

commit = "a" * 40
with patch.object(
    release,
    "api",
    side_effect=[
        json.dumps({"workflow_runs": []}),
        json.dumps({"workflow_runs": [{"head_sha": "1" * 40}]}),
        json.dumps({"status": "ahead", "files": [{"filename": "core/decimal.blood"}]}),
    ],
):
    release.check_ci(commit)

try:
    with patch.object(
        release,
        "api",
        side_effect=[
            json.dumps({"workflow_runs": []}),
            json.dumps({"workflow_runs": [{"head_sha": "1" * 40}]}),
            json.dumps({"status": "ahead", "files": [{"filename": "apps/site/src/App.tsx"}]}),
        ],
    ):
        release.check_ci(commit)
except ValueError as err:
    assert "workspace CI" in str(err)
else:
    raise AssertionError("Expected ValueError for changed ci.yml path")

print(json.dumps({"count": len(patterns)}))
`;

test('blood_release.py parses ci.yml push paths and enforces path-filter CI checks', () => {
  const output = execFileSync('python3', ['-B', '-c', pythonCheck], { encoding: 'utf8' });
  const result = JSON.parse(output);
  assert.ok(result.count > 0);
});
