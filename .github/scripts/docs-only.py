"""Skip expensive checks only for an explicitly listed set of prose-only files."""
import os
import subprocess

DOCS = {
    "README.md", "README.ja.md", "SETUP.md", "SETUP.ja.md",
    "DEVELOPMENT.md", "DEVELOPMENT.ja.md",
    "docs/connecting-agents.md", "docs/connecting-agents.ja.md",
    "docs/design.md", "docs/design.ja.md",
}


def docs_only(paths: list[str]) -> bool:
    return bool(paths) and all(path in DOCS for path in paths)


if __name__ == "__main__":
    try:
        diff = subprocess.run(
            ["git", "diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD"],
            check=True, capture_output=True,
        ).stdout
        paths = [part.decode("utf-8") for part in diff.split(b"\0") if part]
        result = docs_only(paths)
    except (OSError, UnicodeError, subprocess.CalledProcessError):
        result = False
    print("Documentation-only change: expensive checks will be skipped." if result else "Full verification required.")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        print(f"docs_only={str(result).lower()}", file=output)
