import gzip
from datetime import datetime, timezone

from ingest.clearinghouse import load_file, parse_time, readings_from_lines
from ingest.records import ReadingRecord, SensorRecord

SENSORS = [
    SensorRecord("pems-717046", "I-405 Northbound: Wilshire Blvd", "I-405", "N", 34.059, -118.448, 5, "pems", 31.2),
    SensorRecord("pems-717047", "I-10 Westbound: Alameda St", "I-10", "W", 34.03, -118.27, 4, "pems", 15.0),
]
LANES = ",2,90,.08,61.2,1" * 5  # per-lane columns, ignored
ROWS = [
    "11/30/2026 17:05:00,717046,7,405,N,ML,.5,50,100,452,.1109,59.0" + LANES,  # measured
    "11/30/2026 17:05:00,717047,7,10,W,ML,.4,40,0,459,.1,59.6" + LANES,  # estimated
    "11/30/2026 17:05:00,717046,7,405,N,HV,.5,10,100,100,.05,65" + LANES,  # HOV lane: not tracked
    "11/30/2026 17:05:00,999999,7,5,S,ML,.5,40,100,300,.1,60" + LANES,  # station not tracked
    "11/30/2026 17:10:00,717046,7,405,N,ML,.5,50,100,,.1,58" + LANES,  # no flow
    "11/30/2026 17:15:00,717046,7,405,N,ML,.5,50,100,400,.1,250" + LANES,  # impossible speed
    "garbage",
]


def test_reads_pacific_time():
    assert parse_time("11/30/2026 17:05:00") == datetime(2026, 12, 1, 1, 5, tzinfo=timezone.utc)  # PST, UTC-8
    assert parse_time("07/01/2026 08:00:00") == datetime(2026, 7, 1, 15, 0, tzinfo=timezone.utc)  # PDT, UTC-7


def test_keeps_measured_mainline_rows_of_tracked_stations():
    out = list(readings_from_lines(ROWS, {s.id for s in SENSORS}))
    readings = [r for r in out if isinstance(r, ReadingRecord)]
    reasons = [r for r in out if isinstance(r, str)]
    assert readings[0] == ReadingRecord("pems-717046", datetime(2026, 12, 1, 1, 5, tzinfo=timezone.utc), 452 * 12, 59.0, 0.1109)
    assert len(readings) == 2  # the impossible speed is caught later, by validation
    assert sorted(reasons) == ["imputed", "malformed", "missing_flow"]


def test_loads_a_gzipped_day_with_validation(tmp_path):
    path = tmp_path / "d07_text_station_5min_2026_11_30.txt.gz"
    with gzip.open(path, "wt") as f:
        f.write("\n".join(ROWS) + "\n")
    inserted, reasons = load_file(path, SENSORS)  # no database: counts what would be stored
    assert inserted == 1
    assert reasons == {"imputed": 1, "missing_flow": 1, "malformed": 1, "impossible_speed": 1}
