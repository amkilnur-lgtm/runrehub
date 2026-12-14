"""Build and test exactly the Git revision that will be published."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile


def verify(revision: str) -> None:
    npm = shutil.which("npm")
    if not npm:
        raise FileNotFoundError("npm")
    # Не берём локальные .env, node_modules и незавершённые правки.
    with tempfile.TemporaryDirectory(prefix="runrehab-release-") as directory:
        archive = Path(directory) / "source.zip"
        subprocess.run(["git", "archive", "--format=zip", "-o", str(archive), revision], check=True)
        with zipfile.ZipFile(archive) as source:
            source.extractall(directory)
        for command in ([npm, "ci", "--workspaces"], [npm, "run", "build"], ["node", "server/dist/test.js"]):
            subprocess.run(command, cwd=directory, check=True)


def main() -> int:
    try:
        revision = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
        print(f"Checking {revision}", flush=True)
        verify(revision)
        if subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip() != revision:
            print("HEAD changed during verification. Release stopped.", file=sys.stderr)
            return 1
        subprocess.run(["git", "push"], check=True)
        return subprocess.call([sys.executable, "scripts/deploy.py", "--revision", revision])
    except subprocess.CalledProcessError as error:
        print(f"Release stopped before deployment: {error}", file=sys.stderr)
        return error.returncode
    except KeyboardInterrupt:
        print("\nRelease interrupted by user.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
