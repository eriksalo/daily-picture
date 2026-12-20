"""Build the painting site's catalogue of famous public-domain paintings.

Asks Wikidata for the works of well-known artists who died before 1955
(public domain: life + 70 years), ranked by how many Wikipedia language
editions have an article about the work - a fair stand-in for "famous".
Three sources are merged, each with its own bar and its own share of the
catalogue, because one bar for all would return only European oil painting:
Japanese prints and paintings have far fewer Wikipedia articles each than a
minor Van Gogh. Then asks Wikimedia Commons for each image's size and drops
shapes that cannot fill the frame.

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
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any

log = logging.getLogger("build_paintings")

USER_AGENT = "daily-painting-frame/1.0 (personal e-ink picture frame; catalogue build)"
SPARQL_URL = "https://query.wikidata.org/sparql"
COMMONS_API = "https://commons.wikimedia.org/w/api.php"
WIKIDATA_API = "https://www.wikidata.org/w/api.php"
LEAD_IMAGE_WIKIS = ("en", "de", "fr", "es", "it", "nl")
CACHE_DIR = Path(__file__).resolve().parent / ".cache"
OUTPUT = Path(__file__).resolve().parent.parent / "amplify/functions/generate-daily-painting/paintings.json"

MAX_TITLE_LENGTH = 70     # longer than this is a description, or vandalism, not a title
PUBLIC_DOMAIN_DEATH_YEAR = 1955
# width / height. The frame stands in landscape and the Lambda only shows
# works that cover 80% of the panel (MIN_PANEL_COVERAGE in handler.ts, with
# photopainter.ts's MAX_OVERFILL): that is this range. Anything outside it
# would sit in the catalogue and never be picked.
MIN_ASPECT = 1.19
MAX_ASPECT = 2.3
MIN_SHORT_SIDE = 900
# Commons will not make a thumbnail of a scan this big ("Original too large
# to thumbnail", HTTP 422), and the best-known paintings are exactly the ones
# with gigapixel scans. For those a smaller file of the same painting is
# looked up instead (find_smaller_copy).
MAX_PIXELS = 150_000_000
SAME_PAINTING_ASPECT_TOLERANCE = 0.02

# Not for a frame in the living room, however famous.
EXCLUDED_ITEMS = {
    "Q334138",   # L'Origine du monde
    "Q1247921",  # The Dream of the Fisherman's Wife
}
# Came back from the query but are not a picture: temples whose rooms a
# painter decorated, a carving, a tea bowl, a lacquer box, mural cycles.
EXCLUDED_ITEMS |= {
    "Q377386",    # Shoren-in Temple
    "Q3076940",   # Manshu-in Temple
    "Q11432091",  # Daijo-ji Temple
    "Q788917",    # Nemuri-neko
    "Q17212214",  # Fujisan (tea bowl)
    "Q107045268", # Writing Box with Pontoon Bridge
    "Q16901524",  # The Epic of American Civilization
    "Q94705922",  # Prometheus (Orozco mural)
    "Q20015160",  # Fuente Alemana de Santiago (fountain)
    "Q98578061",  # Hofgarten (Eberlein, sculptor)
    "Q3585978",   # Eglise du Sacre-Coeur de Gentilly (church)
    "Q29383310",  # Biographies of Lian Po and Lin Xiangru (calligraphy)
    "Q15912677",  # Calligraphy on Szechwan Silk
}
EXCLUDED_GENRES = {
    "Q1048478",  # shunga
}
# Things an artist's name is attached to that are not one picture.
EXCLUDED_TYPES = {
    "Q19960510",  # series of prints
    "Q15727816",  # painting series
    "Q7725634",   # literary work
    "Q571",       # book
    "Q47461344",  # written work
    "Q860861",    # sculpture
    "Q179700",    # statue
}

# Starts from well-known painters rather than from all paintings: ranking
# every painting on Wikidata by sitelinks times the query service out.
# Labels on Wikidata that were wrong when the catalogue was built.
TITLE_FIXES: dict[str, str] = {
    "Q311243": "Wanderer above the Sea of Fog",
}



@dataclass(frozen=True)
class Source:
    """One slice of the catalogue: whose works, how famous, how many."""
    name: str
    artists: str               # SPARQL pattern binding ?creator
    min_artist_sitelinks: int
    works: str                 # SPARQL pattern restricting ?item, may be empty
    min_sitelinks: int
    quota: int
    max_per_artist: int = 0    # 0 = no limit; keeps one print series from filling a source


PAINTER = "?creator wdt:P106 wd:Q1028181 ."
SOURCES = (
    # Ukiyo-e prints are typed a dozen ways (woodblock print, colour woodcut,
    # print...), so the type is not constrained here; EXCLUDED_TYPES weeds out
    # series and books afterwards.
    Source("Japan", f"?creator wdt:P27 wd:Q17 . {PAINTER}", 8, "", 2, 160, max_per_artist=30),
    Source(
        "China, Korea, India, Persia, Ottoman, Latin America",
        "VALUES ?country { wd:Q148 wd:Q8733 wd:Q9903 wd:Q7462 wd:Q28179 wd:Q668 "
        f"wd:Q129286 wd:Q794 wd:Q12560 wd:Q96 wd:Q414 wd:Q155 }} ?creator wdt:P27 ?country . {PAINTER}",
        5, "", 2, 120, max_per_artist=6,
    ),
    # Last: it is the slow one, and the others are cached by then.
    Source("western canon", PAINTER, 30, "?item wdt:P31 wd:Q3305213 .", 8, 520),
)

# The query service allows one request a minute when it is under strain.
SPARQL_INTERVAL_S = 65


def sparql_for(source: Source) -> str:
    return f"""
SELECT ?item ?links ?image ?inception ?type ?genre ?itemLabel ?creatorLabel WHERE {{
  # Evaluate in the order written: artists first, then their works. Left to
  # itself the optimiser starts from "has an image" when there is no type to
  # anchor on, and the Japan query times out half-way through its answer.
  hint:Query hint:optimizer "None" .
  {{ SELECT ?creator WHERE {{
      {source.artists}
      ?creator wikibase:sitelinks ?fame ; wdt:P570 ?died .
      FILTER(?fame >= {source.min_artist_sitelinks}) FILTER(YEAR(?died) < {PUBLIC_DOMAIN_DEATH_YEAR})
  }} }}
  ?item wdt:P170 ?creator ; wikibase:sitelinks ?links .
  FILTER(?links >= {source.min_sitelinks})
  {source.works}
  ?item wdt:P18 ?image .
  OPTIONAL {{ ?item wdt:P571 ?inception }}
  OPTIONAL {{ ?item wdt:P31 ?type }}
  OPTIONAL {{ ?item wdt:P136 ?genre }}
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
            wait_s = max(int(error.headers.get("Retry-After") or 10 * attempt),
                         SPARQL_INTERVAL_S if url == SPARQL_URL else 0)
            log.warning(f"HTTP {error.code} from {urllib.parse.urlsplit(url).netloc}; retrying in {wait_s} s")
            time.sleep(wait_s)
    raise RuntimeError("unreachable")


def to_ascii(text: str) -> str:
    """The frame's fonts are 7-bit; fold accents rather than lose letters."""
    replaced = text.replace("’", "'").replace("‘", "'").replace("–", "-").replace("—", "-")
    folded = unicodedata.normalize("NFKD", replaced)
    return folded.encode("ascii", "ignore").decode("ascii").strip()


def query_paintings(source: Source) -> list[dict[str, Any]]:
    rows = fetch_json(SPARQL_URL, {"query": sparql_for(source), "format": "json"})["results"]["bindings"]
    paintings: dict[str, dict[str, Any]] = {}
    unwanted: set[str] = set()
    for row in rows:
        item = row["item"]["value"].rsplit("/", 1)[-1]
        kind = row.get("type", {}).get("value", "").rsplit("/", 1)[-1]
        genre = row.get("genre", {}).get("value", "").rsplit("/", 1)[-1]
        if kind in EXCLUDED_TYPES or genre in EXCLUDED_GENRES:
            unwanted.add(item)   # may be one of several rows for the item
        title = row["itemLabel"]["value"]
        artist = row["creatorLabel"]["value"]
        title = TITLE_FIXES.get(item, title)
        if item in EXCLUDED_ITEMS or len(title) > MAX_TITLE_LENGTH:
            continue
        if item in paintings:
            continue   # second image, type or creator of the same work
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
    kept = [painting for item, painting in paintings.items() if item not in unwanted and painting["title"]]
    # Sorted here: ORDER BY pushes the query past the service's time limit.
    return sorted(kept, key=lambda painting: -painting["sitelinks"])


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


def select(source: Source) -> list[dict[str, Any]]:
    """The source's most famous works that suit the frame, up to its quota."""
    candidates = query_paintings(source)
    log.info(f"{source.name}: {len(candidates)} works with at least {source.min_sitelinks} Wikipedia articles")
    sizes = fetch_sizes([painting["file"] for painting in candidates])
    kept: list[dict[str, Any]] = []
    per_artist: Counter[str] = Counter()
    for painting in candidates:
        if len(kept) == source.quota:
            break
        if source.max_per_artist and per_artist[painting["artist"]] >= source.max_per_artist:
            continue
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
        per_artist[painting["artist"]] += 1
    log.info(f"{source.name}: kept {len(kept)}")
    return kept


def cache_path(source: Source) -> Path:
    return CACHE_DIR / f"{source.name.split(',')[0].lower().replace(' ', '-')}.json"


def build(refresh: bool) -> list[dict[str, Any]]:
    """Each source's selection is cached: a run takes half an hour of
    throttled lookups, and the query service fails often enough that losing
    the finished sources to a failure in the last one is not acceptable."""
    catalogue: dict[str, dict[str, Any]] = {}
    asked = False
    for source in SOURCES:
        cached = cache_path(source)
        if cached.is_file() and not refresh:
            chosen = json.loads(cached.read_text(encoding="ascii"))
            log.info(f"{source.name}: {len(chosen)} from {cached.name} (--refresh to ask again)")
        else:
            if asked:
                time.sleep(SPARQL_INTERVAL_S)
            asked = True
            chosen = select(source)
            CACHE_DIR.mkdir(exist_ok=True)
            cached.write_text(json.dumps(chosen, ensure_ascii=True), encoding="ascii")
        for painting in chosen:
            catalogue.setdefault(painting["id"], painting)
    return sorted(catalogue.values(), key=lambda painting: -painting["sitelinks"])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--dry-run", action="store_true", help="print the catalogue instead of writing it")
    parser.add_argument("--refresh", action="store_true", help="ask Wikidata again instead of using tools/.cache")
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO, format="%(message)s")

    catalogue = build(args.refresh)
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
