from bin.fetch_data import Building, in_city, join_units, map_buildings, readable


def house(x: float, y: float, year: int, address: str) -> Building:
    return Building(
        x=x, y=y, year=year, address=address, neighborhood="LYNDALE",
        is_apartment=False, units=1, other_addresses=(),
    )  # fmt: skip


def condo(x: float, y: float, year: int, address: str) -> Building:
    return house(x, y, year, address)._replace(is_apartment=True)


def test_in_city_rejects_missing_and_garbled_locations():
    assert in_city(house(534436.1, 156153.0, 1910, "1 A ST"))
    assert not in_city(house(0, 0, 1910, "1 A ST"))
    assert not in_city(house(534436.1, 1493295791, 1910, "1 A ST"))


def test_readable_keeps_directions_and_expands_city_abbreviations():
    assert readable("8TH ST SE ") == "8th St SE"
    assert readable("MCKINLEY ST NE") == "McKinley St NE"
    assert readable("CEDAR RSIDE/WEST BANK") == "Cedar Riverside/West Bank"
    assert readable("PROSPECT PK/E RIVER RD") == "Prospect Park/E River Rd"


def test_join_units_makes_one_building_of_units_sharing_a_place_or_an_address():
    same_place = [condo(530011, 165275, 2003, "561 10TH ST S"), condo(530011, 165275, 2003, "563 10TH ST S")]
    same_address = condo(530050, 165275, 2003, "563 10TH ST S")
    assert join_units([*same_place, same_address]) == [
        same_place[0]._replace(units=3, other_addresses=("563 10TH ST S",))
    ]


def test_join_units_counts_homes_once_when_each_parcel_gives_the_whole_building():
    parcel = condo(531694, 168015, 2022, "530 3RD ST S")._replace(units=236)
    assert join_units([parcel, parcel]) == [parcel]


def test_join_units_keeps_the_buildings_of_a_rental_complex_apart():
    building = condo(527000, 172000, 2004, "1000 ALDRICH AVE N")._replace(units=6)
    buildings = [building, building._replace(x=527200)]
    assert join_units(buildings) == buildings


def test_join_units_keeps_buildings_of_different_years_apart():
    buildings = [condo(529630, 176171, 1892, "1219 MARSHALL ST NE"), condo(529630, 176171, 2013, "1219 MARSHALL ST NE")]
    assert join_units(buildings) == buildings


def test_map_buildings_puts_the_oldest_first():
    buildings = [
        condo(523000, 187000, 1851, "12 B AVE S")._replace(units=5, other_addresses=("14 B AVE S",)),
        house(513000, 197000, 1849, "708 8TH ST SE "),
    ]
    assert map_buildings(buildings) == {
        "firstYear": 1849,
        "counts": [1, 0, 1],
        "xy": [0, 0, 10000, 10000],
        "numbers": ["708", "12"],
        "streets": ["8th St SE", "B Ave S"],
        "street": [0, 1],
        "neighborhoods": ["Lyndale"],
        "neighborhood": [0, 0],
        "isApartment": [0, 1],
        "units": [1, 5],
        "otherAddresses": [["14", 1, 1]],
    }
