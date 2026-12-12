"""Build the painting site's catalogue of famous public-domain paintings.

Asks Wikidata for the paintings of well-known painters who died before 1955
(public domain: life + 70 years), ranked by how many Wikipedia language
editions have an article about the painting - a fair stand-in for "famous".
Then asks
Wikimedia Commons for each image's size and drops shapes that cannot sit well
on an 800x480 frame.

    python tools/build_paintings.py --dry-run      # print what would be kept
    python tools/build_paintings.py                # write paintings.json

The result is committed; the Lambda reads it and never queries Wikidata.
"""
from __future__ import annotations

import argparse
import json
import logging
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

log = logging.getLogger("build_paintings")

USER_AGENT = "daily-painting-frame/1.0 (personal e-ink picture frame; catalogue build)"
SPARQL_URL = "https://query.wikidata.org/sparql"
COMMONS_API = "https://commons.wikimedia.org/w/api.php"
WIKIDATA_API = "https://www.wikidata.org/w/api.php"
LEAD_IMAGE_WIKIS = ("en", "de", "fr", "es", "it", "nl")
OUTPUT = Path(__file__).resolve().parent.parent / "amplify/functions/generate-daily-painting/paintings.json"

MIN_SITELINKS = 12
MIN_PAINTER_SITELINKS = 40
MAX_TITLE_LENGTH = 70     # longer than this is a description, or vandalism, not a title
PUBLIC_DOMAIN_DEATH_YEAR = 1955
MIN_ASPECT = 0.62          # width / height; taller than this is a sliver on the frame
MAX_ASPECT = 2.2
MIN_SHORT_SIDE = 900
CATALOGUE_SIZE = 400
# Commons will not make a thumbnail of a scan this big ("Original too large
# to thumbnail", HTTP 422), and the best-known paintings are exactly the ones
# with gigapixel scans. For those a smaller file of the same painting is
# looked up instead (find_smaller_copy).
MAX_PIXELS = 150_000_000
SAME_PAINTING_ASPECT_TOLERANCE = 0.02

# Not for a frame in the living room, however famous.
EXCLUDED_ITEMS = {
    "Q334138",   # L'Origine du monde
}

# Starts from well-known painters rather than from all paintings: ranking
# every painting on Wikidata by sitelinks times the query service out.
# Labels on Wikidata that were wrong when the catalogue was built.
TITLE_FIXES: dict[str, str] = {
    "Q311243": "Wanderer above the Sea of Fog",
}

QUERY = f"""
SELECT ?item ?links ?image ?inception ?itemLabel ?creatorLabel WHERE {{
  {{ SELECT ?creator WHERE {{
      ?creator wdt:P106 wd:Q1028181 ; wikibase:sitelinks ?fame ; wdt:P570 ?died .
      FILTER(?fame >= {MIN_PAINTER_SITELINKS}) FILTER(YEAR(?died) < {PUBLIC_DOMAIN_DEATH_YEAR})
  }} }}
  ?item wdt:P170 ?creator ; wdt:P31 wd:Q3305213 ; wikibase:sitelinks ?links .
  FILTER(?links >= {MIN_SITELINKS})
  ?item wdt:P18 ?image .
  OPTIONAL {{ ?item wdt:P571 ?inception }}
  ?item rdfs:label ?itemLabel . FILTER(LANG(?itemLabel) = "en")
  ?creator rdfs:label ?creatorLabel . FILTER(LANG(?creatorLabel) = "en")
}}
"""


def fetch_json(url: str, params: dict[str, str], attempts: int = 5) -> Any:
    request = urllib.request.Request(
        f"{url}?{urllib.parse.urlencode(params)}",
        headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
    )
    for attempt in range(1, attempts + 1):
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code not in (429, 500, 502, 503, 504) or attempt == attempts:
                raise
            wait_s = int(error.headers.get("Retry-After") or 10 * attempt)
            log.warning(f"HTTP {error.code} from {urllib.parse.urlsplit(url).netloc}; retrying in {wait_s} s")
            time.sleep(wait_s)
    raise RuntimeError("unreachable")


def to_ascii(text: str) -> str:
    """The frame's fonts are 7-bit; fold accents rather than lose letters."""
    replaced = text.replace("’", "'").replace("‘", "'").replace("–", "-").replace("—", "-")
    folded = unicodedata.normalize("NFKD", replaced)
    return folded.encode("ascii", "ignore").decode("ascii").strip()


def query_paintings() -> list[dict[str, Any]]:
    rows = fetch_json(SPARQL_URL, {"query": QUERY, "format": "json"})["results"]["bindings"]
    paintings: dict[str, dict[str, Any]] = {}
    for row in rows:
        item = row["item"]["value"].rsplit("/", 1)[-1]
        title = row["itemLabel"]["value"]
        artist = row["creatorLabel"]["value"]
        title = TITLE_FIXES.get(item, title)
        if item in EXCLUDED_ITEMS or len(title) > MAX_TITLE_LENGTH:
            continue
        if item in paintings:
            continue   # second image or second creator of the same painting
        file_name = urllib.parse.unquote(row["image"]["value"].rsplit("/", 1)[-1])
        inception = row.get("inception", {}).get("value", "")
        year = inception.lstrip("+-")[:4].lstrip("0") if inception else ""
        paintings[item] = {
            "id": item,
            "title": to_ascii(title),
            "artist": to_ascii(artist),
            "year": year,
            "file": file_name,
            "sitelinks": int(row["links"]["value"]),
        }
    # Sorted here: ORDER BY pushes the query past the service's time limit.
    return sorted(paintings.values(), key=lambda painting: -painting["sitelinks"])


def fetch_sizes(file_names: list[str]) -> dict[str, tuple[int, int]]:
    sizes: dict[str, tuple[int, int]] = {}
    for start in range(0, len(file_names), 50):
        batch = file_names[start:start + 50]
        reply = fetch_json(COMMONS_API, {
            "action": "query", "format": "json", "prop": "imageinfo",
            "iiprop": "size|mime", "titles": "|".join(f"File:{name}" for name in batch),
        })
        renamed = {entry["to"]: entry["from"] for entry in reply["query"].get("normalized", [])}
        for page in reply["query"]["pages"].values():
            info = (page.get("imageinfo") or [{}])[0]
            if info.get("mime") not in ("image/jpeg", "image/png", "image/tiff"):
                continue
            if "width" not in info:
                continue   # a file local to one Wikipedia, not on Commons
            asked = renamed.get(page["title"], page["title"]).removeprefix("File:")
            sizes[asked] = (int(info["width"]), int(info["height"]))
        time.sleep(0.5)
    return sizes


def suits_frame(width: int, height: int) -> bool:
    return MIN_ASPECT <= width / height <= MAX_ASPECT and min(width, height) >= MIN_SHORT_SIDE


def lead_images(item: str) -> list[str]:
    """Lead image of the painting's own Wikipedia article, in several languages."""
    entity = fetch_json(WIKIDATA_API, {
        "action": "wbgetentities", "format": "json", "ids": item,
        "props": "sitelinks", "sitefilter": "|".join(f"{wiki}wiki" for wiki in LEAD_IMAGE_WIKIS),
    })["entities"][item]
    names: list[str] = []
    for wiki in LEAD_IMAGE_WIKIS:
        sitelink = entity.get("sitelinks", {}).get(f"{wiki}wiki")
        if not sitelink:
            continue
        reply = fetch_json(f"https://{wiki}.wikipedia.org/w/api.php", {
            "action": "query", "format": "json", "prop": "pageimages",
            "piprop": "name", "titles": sitelink["title"],
        })
        for page in reply.get("query", {}).get("pages", {}).values():
            name = page.get("pageimage")
            if name and name.replace("_", " ") not in names:
                names.append(name.replace("_", " "))
        time.sleep(0.3)
    return names


def find_smaller_copy(painting: dict[str, Any], width: int, height: int) -> tuple[str, int, int] | None:
    """Another Commons file of the same painting that Commons can resize.

    Only files that some Wikipedia uses as the lead image of its article
    about this painting are considered, and only if their shape matches the
    oversized scan's - which rules out details and framed photographs. A
    search of Commons by title was tried first and returned the wrong
    picture too often (a building for Manet's "The Old Musician").
    """
    names = lead_images(painting["id"])
    sizes = fetch_sizes(names) if names else {}
    wanted = width / height
    matches: list[tuple[str, int, int]] = []
    for name, (w, h) in sizes.items():
        same_shape = abs(w / h - wanted) / wanted <= SAME_PAINTING_ASPECT_TOLERANCE
        if same_shape and w * h <= MAX_PIXELS and min(w, h) >= MIN_SHORT_SIDE:
            matches.append((name, w, h))
    return max(matches, key=lambda match: match[1] * match[2]) if matches else None


def build() -> list[dict[str, Any]]:
    candidates = query_paintings()
    log.info(f"{len(candidates)} paintings with at least {MIN_SITELINKS} Wikipedia articles")
    sizes = fetch_sizes([painting["file"] for painting in candidates])
    kept: list[dict[str, Any]] = []
    for painting in candidates:
        if len(kept) == CATALOGUE_SIZE:
            break
        size = sizes.get(painting["file"]) or sizes.get(painting["file"].replace("_", " "))
        if not size or not suits_frame(*size):
            log.debug(f"dropped {painting['title']} ({size})")
            continue
        file_name, width, height = painting["file"], size[0], size[1]
        if width * height > MAX_PIXELS:
            smaller = find_smaller_copy(painting, width, height)
            if not smaller:
                log.warning(f"dropped {painting['title']}: {width}x{height} scan and no smaller copy found")
                continue
            file_name, width, height = smaller
            log.info(f"{painting['title']}: using {file_name} ({width}x{height})")
        kept.append({**painting, "file": file_name, "width": width, "height": height})
    return kept


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--dry-run", action="store_true", help="print the catalogue instead of writing it")
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO, format="%(message)s")

    catalogue = build()
    log.info(f"{len(catalogue)} paintings kept")
    if args.dry_run:
        for painting in catalogue:
            log.info(f"{painting['sitelinks']:4d}  {painting['title']} - {painting['artist']} ({painting['year']})")
        return
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(json.dumps(catalogue, indent=1, ensure_ascii=True) + "\n", encoding="ascii")
    log.info(f"wrote {OUTPUT}")


if __name__ == "__main__":
    main()
