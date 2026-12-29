#!/usr/bin/env python3
"""Download what the map in site/ draws: homes, water, parks and streets.

Homes are houses, townhouses, apartment buildings, condominiums and co-ops. The
city lists each condominium separately, so they are joined into buildings. Only
the columns the map uses are requested, so that owners' names never leave the
city's server.

Every layer is in the city's own coordinates (Hennepin County feet), so that the
layers line up without conversion.
"""

import argparse
import json
import random
import re
import urllib.parse
import urllib.request
from collections import defaultdict
from collections.abc import Hashable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import NamedTuple

SERVICES_URL = "https://services.arcgis.com/afSMGVsC7QlRK1kZ/arcgis/rest/services"
PARCELS = "Assessing_Department_Parcel_Data_2026"
WATER = "Water_Basemap"
PARKS = "Parks_Basemap"
STREETS = "PW_Street_Centerline"

HOUSE_TYPES = {
    "RESIDENTIAL 1 UNIT",
    "RESIDENTIAL 1 UNIT  - LAKESHORE",
    "RESIDENTIAL 1 UNIT - TOWNHOUSE",
    "RESIDENTIAL 1 UNIT - ZERO LOT LINE",
    "RESIDENTIAL 2 UNITS",
    "RESIDENTIAL 3 UNITS",
}
APARTMENT_TYPES = {"APARTMENT", "MIXED USE - COMMERCIAL IND/APARTMENT", "RESIDENTIAL CO-OP MASTER"}
# Each of these rows is one home in a larger building.
SINGLE_UNIT_TYPES = {"RESIDENTIAL 1 UNIT - CONDOMINIUM", "RESIDENTIAL 1 UNIT - CO-OP"}

EVERYTHING = "1=1"
PAGE_SIZE = 1000
PARALLEL_REQUESTS = 4

# A box around the city. Its northwest corner is the map's origin.
WEST, EAST = 513_000, 549_000
SOUTH, NORTH = 136_000, 197_000

DIRECTIONS = {"N", "S", "E", "W", "NE", "NW", "SE", "SW"}
ABBREVIATIONS = {
    "RSIDE": "Riverside",
    "IS": "Island",
    "PK": "Park",
    "SQ": "Square",
    "HGTS": "Heights",
    "NORTHLOOP": "North Loop",
}


class Building(NamedTuple):
    x: float
    y: float
    year: int
    address: str
    neighborhood: str
    is_apartment: bool
    # Zero where the city does not say.
    units: int
    other_addresses: tuple[str, ...]


def query(service: str, params: dict[str, str | int]) -> dict:
    url = f"{SERVICES_URL}/{service}/FeatureServer/0/query?"
    url += urllib.parse.urlencode({"f": "json", **params})
    with urllib.request.urlopen(url, timeout=60) as response:
        result = json.load(response)
    if "error" in result:
        raise RuntimeError(result["error"])
    return result


def fetch_rows(service: str, where: str, order: str, params: dict[str, str | int]) -> list[dict]:
    total = query(service, {"where": where, "returnCountOnly": "true"})["count"]

    def fetch_page(offset: int) -> list[dict]:
        page = {"resultOffset": offset, "resultRecordCount": PAGE_SIZE}
        return query(service, {"where": where, "orderByFields": order, **page, **params})["features"]

    rows: list[dict] = []
    with ThreadPoolExecutor(PARALLEL_REQUESTS) as pool:
        for page in pool.map(fetch_page, range(0, total, PAGE_SIZE)):
            rows += page
            print(f"{service}: {len(rows):,} of {total:,}", flush=True)
    if len(rows) != total:
        raise RuntimeError(f"{service} returned {len(rows)} of {total} rows")
    return rows


def count_units(row: dict) -> int:
    is_master = "Master" in (row["BUILDINGUSE"] or "")
    is_single = row["PROPERTYTYPE"] in SINGLE_UNIT_TYPES and not is_master
    return 1 if is_single else row["TOTALUNITS"] or 0


def fetch_parcels() -> list[Building]:
    fields = "X,Y,YEARBUILT,ADDRESSFORMATTED,NEIGHBORHOOD,PROPERTYTYPE,BUILDINGUSE,TOTALUNITS"
    types = ", ".join(f"'{name}'" for name in sorted(HOUSE_TYPES | APARTMENT_TYPES | SINGLE_UNIT_TYPES))
    where = f"YEARBUILT > 0 AND PROPERTYTYPE IN ({types})"
    params = {"outFields": fields, "returnGeometry": "false"}
    rows = [row["attributes"] for row in fetch_rows(PARCELS, where, "ObjectId", params)]
    return [
        Building(
            x=row["X"],
            y=row["Y"],
            year=row["YEARBUILT"],
            address=(row["ADDRESSFORMATTED"] or "").partition("#")[0].strip(),
            neighborhood=row["NEIGHBORHOOD"] or "",
            is_apartment=row["PROPERTYTYPE"] not in HOUSE_TYPES,
            units=count_units(row),
            other_addresses=(),
        )
        for row in rows
    ]


def join_units(parcels: list[Building]) -> list[Building]:
    """Join apartment parcels of the same year into buildings.

    Parcels at one location are one building. Condominiums and co-ops can each
    have a location of their own, so those are also joined by address. Rental
    buildings are not, since a complex can use one address for all of them.
    """
    # Points each parcel at an earlier one in the same building, or at itself.
    earlier = list(range(len(parcels)))

    def first_in_building(idx: int) -> int:
        while earlier[idx] != idx:
            idx = earlier[idx]
        return idx

    seen: dict[Hashable, int] = {}
    for idx, parcel in enumerate(parcels):
        if parcel.is_apartment:
            keys: list[Hashable] = [(parcel.year, round(parcel.x), round(parcel.y))]
            if parcel.address and parcel.units <= 1:
                keys.append((parcel.year, parcel.address))
            for key in keys:
                one, two = first_in_building(idx), first_in_building(seen.setdefault(key, idx))
                earlier[max(one, two)] = min(one, two)

    members: dict[int, list[Building]] = defaultdict(list)
    for idx, parcel in enumerate(parcels):
        members[first_in_building(idx)].append(parcel)

    def homes(group: list[Building]) -> int:
        # Rental parcels each give the count for the whole building.
        singles = sum(parcel.units == 1 for parcel in group)
        return max(singles, *(parcel.units for parcel in group))

    return [
        group[0]._replace(
            units=homes(group),
            other_addresses=tuple(sorted({parcel.address for parcel in group} - {group[0].address, ""})),
        )
        for group in members.values()
    ]


def fetch_shapes(service: str, fields: str, tolerance_feet: int) -> list[dict]:
    params = {
        "outFields": fields,
        "geometryPrecision": 0,
        "maxAllowableOffset": tolerance_feet,
    }
    return fetch_rows(service, EVERYTHING, "OBJECTID", params)


def in_city(building: Building) -> bool:
    return WEST < building.x < EAST and SOUTH < building.y < NORTH


def readable(name: str) -> str:
    """Turn the city's capitals into a name as it would appear on a sign."""

    def fix(match: re.Match[str]) -> str:
        word = match.group()
        if word in DIRECTIONS:
            fixed = word
        elif word in ABBREVIATIONS:
            fixed = ABBREVIATIONS[word]
        elif word.startswith("MC") and len(word) > 3:
            fixed = "Mc" + word[2:].capitalize()
        else:
            fixed = word.capitalize()
        return fixed

    return re.sub(r"[A-Z0-9]+", fix, " ".join(name.split()))


def from_corner(x: float, y: float) -> list[int]:
    return [round(x - WEST), round(NORTH - y)]


def map_buildings(buildings: list[Building]) -> dict[str, int | list]:
    """Arrange buildings from oldest to newest, as parallel lists.

    Buildings are shuffled within a year so that each year fills in all over the
    city at once. xy holds feet east and south of the map's northwest corner.
    otherAddresses holds a number, a street and the building they belong to.
    """
    shuffled = random.Random(0).sample(buildings, len(buildings))
    ordered = sorted(shuffled, key=lambda building: building.year)
    first_year = ordered[0].year
    counts = [0] * (ordered[-1].year - first_year + 1)
    streets: dict[str, int] = {}
    neighborhoods: dict[str, int] = {}

    def split_address(address: str) -> tuple[str, int]:
        number, _, street_name = address.partition(" ")
        return number, streets.setdefault(readable(street_name), len(streets))

    xy: list[int] = []
    addresses: list[tuple[str, int]] = []
    neighborhood: list[int] = []
    other_addresses: list[list[str | int]] = []
    for idx, building in enumerate(ordered):
        counts[building.year - first_year] += 1
        xy += from_corner(building.x, building.y)
        addresses.append(split_address(building.address))
        other_addresses += [[*split_address(other), idx] for other in building.other_addresses]
        name = readable(building.neighborhood)
        neighborhood.append(neighborhoods.setdefault(name, len(neighborhoods)))
    return {
        "firstYear": first_year,
        "counts": counts,
        "xy": xy,
        "numbers": [number for number, _ in addresses],
        "streets": list(streets),
        "street": [street for _, street in addresses],
        "neighborhoods": list(neighborhoods),
        "neighborhood": neighborhood,
        "isApartment": [int(building.is_apartment) for building in ordered],
        "units": [building.units for building in ordered],
        "otherAddresses": other_addresses,
    }


def flat_path(points: list[list[float]]) -> list[int]:
    return [value for x, y in points for value in from_corner(x, y)]


def map_areas(rows: list[dict]) -> list[list[int]]:
    return [flat_path(ring) for row in rows for ring in row["geometry"]["rings"]]


def map_streets(rows: list[dict]) -> list[dict]:
    paths: dict[tuple[str, bool], list[list[int]]] = defaultdict(list)
    for row in rows:
        if "geometry" in row:
            attributes = row["attributes"]
            name = readable(attributes["STREET_O_NAME"] or "")
            is_major = attributes["FUNC_CLASS"] is not None
            paths[name, is_major] += [flat_path(path) for path in row["geometry"]["paths"]]
    return [
        {"name": name, "major": is_major, "paths": street_paths}
        for (name, is_major), street_paths in paths.items()
    ]


def write_script(path: Path, name: str, data: dict) -> None:
    path.write_text(f"const {name} = {json.dumps(data, separators=(',', ':'))};\n")
    print(f"Wrote {path}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=Path("site"), help="directory to write to")
    args = parser.parse_args()

    basemap = {
        "water": map_areas(fetch_shapes(WATER, "OBJECTID", 10)),
        "parks": map_areas(fetch_shapes(PARKS, "OBJECTID", 10)),
        "streets": map_streets(fetch_shapes(STREETS, "STREET_O_NAME,FUNC_CLASS", 5)),
    }
    write_script(args.out / "basemap.js", "BASEMAP", basemap)

    parcels = fetch_parcels()
    located = [parcel for parcel in parcels if in_city(parcel)]
    buildings = join_units(located)
    write_script(args.out / "buildings.js", "BUILDINGS", map_buildings(buildings))
    apartments = [building for building in buildings if building.is_apartment]
    print(f"{len(buildings) - len(apartments):,} houses")
    print(f"{len(apartments):,} apartment buildings, {sum(each.units for each in apartments):,} units")
    print(f"{sum(each.units == 0 for each in apartments):,} apartment buildings with no unit count")
    print(f"Left out {len(parcels) - len(located):,} parcels with no usable location")
    largest = sorted(apartments, key=lambda each: each.units, reverse=True)[:5]
    print("Largest:", ", ".join(f"{each.address} ({each.units:,})" for each in largest))


if __name__ == "__main__":
    main()
