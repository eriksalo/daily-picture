"""Put a ready-made six-colour picture on the PhotoPainter in place of today's painting.

The frame shows whatever `images/<today>/image-photopainter.png` holds and
redraws when `generated_at` in that day's metadata changes. This uploads a
test picture there (after saving the painting it replaces) so the panel can be
judged against a known picture. Press KEY on the frame to fetch it.

    python tools/show_test_picture.py --list
    python tools/show_test_picture.py waveshare-robot
    python tools/show_test_picture.py path/to/picture.png --dry-run
    python tools/show_test_picture.py --restore

The picture must be at most 800x480 and hold only the six pure colours; it is
not converted. Pictures named without a path are looked up in
tools/test-pictures/ (gitignored: Waveshare's demo pictures are theirs).
"""
from __future__ import annotations

import argparse
import json
import logging
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from PIL import Image

log = logging.getLogger("show_test_picture")

PICTURE_DIR = Path(__file__).parent / "test-pictures"
BUCKET_HINT = "dailypaintingimagesbucke"
PANEL_SIZE = (800, 480)
PANEL_COLOURS = {
    (0, 0, 0), (255, 255, 255), (255, 255, 0), (255, 0, 0), (0, 0, 255), (0, 255, 0),
}
PICTURE_KEY = "image-photopainter.png"
METADATA_KEY = "metadata.json"
SAVED_SUFFIX = ".before-test"


def aws(*args: str) -> str:
    result = subprocess.run(["aws", *args], capture_output=True, text=True, check=True)
    return result.stdout


def find_bucket() -> str:
    names = [line.split()[-1] for line in aws("s3", "ls").splitlines() if BUCKET_HINT in line]
    if len(names) != 1:
        raise SystemExit(f"Expected one painting bucket, found {names}")
    return names[0]


def resolve_picture(name: str) -> Path:
    for candidate in (Path(name), PICTURE_DIR / name, PICTURE_DIR / f"{name}.png"):
        if candidate.is_file():
            return candidate
    raise SystemExit(f"No such picture: {name} (try --list)")


def check_picture(path: Path) -> None:
    image = Image.open(path).convert("RGB")
    if image.width > PANEL_SIZE[0] or image.height > PANEL_SIZE[1]:
        raise SystemExit(f"{path.name} is {image.size}; the panel is {PANEL_SIZE}")
    colours = {colour for _, colour in image.getcolors(1 << 24)}
    if not colours <= PANEL_COLOURS:
        raise SystemExit(f"{path.name} has colours the panel cannot show: convert it first")


def exists(bucket: str, key: str) -> bool:
    probe = subprocess.run(
        ["aws", "s3api", "head-object", "--bucket", bucket, "--key", key], capture_output=True
    )
    return probe.returncode == 0


def write_metadata(bucket: str, prefix: str, metadata: dict[str, object]) -> None:
    with tempfile.TemporaryDirectory() as folder:
        local = Path(folder) / METADATA_KEY
        local.write_text(json.dumps(metadata, indent=2), encoding="utf-8")
        aws("s3", "cp", str(local), f"s3://{bucket}/{prefix}/{METADATA_KEY}",
            "--content-type", "application/json", "--only-show-errors")


def show(bucket: str, prefix: str, picture: Path, dry_run: bool) -> None:
    check_picture(picture)
    if dry_run:
        log.info("Would upload %s to s3://%s/%s/%s", picture.name, bucket, prefix, PICTURE_KEY)
        return
    # Keep the painting, once: a second test picture must not overwrite the copy.
    for key in (PICTURE_KEY, METADATA_KEY):
        if not exists(bucket, f"{prefix}/{key}{SAVED_SUFFIX}"):
            aws("s3", "cp", f"s3://{bucket}/{prefix}/{key}",
                f"s3://{bucket}/{prefix}/{key}{SAVED_SUFFIX}", "--only-show-errors")
    metadata = json.loads(aws("s3", "cp", f"s3://{bucket}/{prefix}/{METADATA_KEY}", "-"))
    metadata["title"] = f"Test picture: {picture.stem}"
    metadata["generated_at"] = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
    aws("s3", "cp", str(picture), f"s3://{bucket}/{prefix}/{PICTURE_KEY}",
        "--content-type", "image/png", "--only-show-errors")
    write_metadata(bucket, prefix, metadata)
    log.info("%s is up. Press KEY on the frame to fetch it.", picture.stem)


def restore(bucket: str, prefix: str, dry_run: bool) -> None:
    if not exists(bucket, f"{prefix}/{PICTURE_KEY}{SAVED_SUFFIX}"):
        raise SystemExit("Nothing to restore for today")
    if dry_run:
        log.info("Would restore today's painting in s3://%s/%s", bucket, prefix)
        return
    aws("s3", "mv", f"s3://{bucket}/{prefix}/{PICTURE_KEY}{SAVED_SUFFIX}",
        f"s3://{bucket}/{prefix}/{PICTURE_KEY}", "--only-show-errors")
    metadata = json.loads(aws("s3", "cp", f"s3://{bucket}/{prefix}/{METADATA_KEY}{SAVED_SUFFIX}", "-"))
    # A new stamp, or the frame would not redraw the painting it already had.
    metadata["generated_at"] = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
    write_metadata(bucket, prefix, metadata)
    aws("s3", "rm", f"s3://{bucket}/{prefix}/{METADATA_KEY}{SAVED_SUFFIX}", "--only-show-errors")
    log.info("Today's painting is back. Press KEY on the frame to fetch it.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("picture", nargs="?", help="a name from --list, or a PNG path")
    parser.add_argument("--list", action="store_true", help="list the pictures in tools/test-pictures")
    parser.add_argument("--restore", action="store_true", help="put today's painting back")
    parser.add_argument("--dry-run", action="store_true", help="check and report, upload nothing")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(message)s")

    if args.list:
        for path in sorted(PICTURE_DIR.glob("*.png")):
            log.info(path.stem)
        return
    if not args.restore and not args.picture:
        parser.error("name a picture, or use --list or --restore")

    prefix = f"images/{datetime.now(timezone.utc):%Y-%m-%d}"
    bucket = find_bucket()
    try:
        if args.restore:
            restore(bucket, prefix, args.dry_run)
        else:
            show(bucket, prefix, resolve_picture(args.picture), args.dry_run)
    except subprocess.CalledProcessError as error:
        sys.exit(f"aws failed: {error.stderr.strip()}")


if __name__ == "__main__":
    main()
