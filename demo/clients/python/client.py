"""A wall tile. Reads the demo flags through Rosetta with the stock OpenFeature
SDK and the community OFREP provider, and tells the wall what it got.
There is no Flagsmith SDK here, and nothing Flagsmith-specific but the API key."""

import os
import sys
import time

import requests
from openfeature import api
from openfeature.contrib.provider.ofrep import OFREPProvider
from openfeature.evaluation_context import EvaluationContext

ROSETTA_URL = os.environ.get("ROSETTA_URL", "http://localhost:8080").rstrip("/")
WALL_URL = os.environ.get("WALL_URL", "http://localhost:3000").rstrip("/")
ENVIRONMENT_KEY = os.environ.get("FLAGSMITH_ENVIRONMENT_KEY", "rosetta-demo-key")


def interval_ms() -> int:
    """INTERVAL_MS when it is a positive whole number, otherwise two seconds."""
    raw = os.environ.get("INTERVAL_MS") or "2000"
    if raw.isdigit() and int(raw) > 0:
        return int(raw)
    print(f"INTERVAL_MS must be a positive whole number, not {raw!r}; using 2000", file=sys.stderr)
    return 2000


INTERVAL_MS = interval_ms()

TILE = {
    "id": "python",
    "language": "Python",
    "sdk": "openfeature-sdk",
    "provider": "openfeature-provider-ofrep",
}
CONTEXT = EvaluationContext(targeting_key="wall-python")

api.set_provider(OFREPProvider(ROSETTA_URL, headers_factory=lambda: {"X-API-Key": ENVIRONMENT_KEY}))
client = api.get_client()


def read_flags() -> dict:
    """Each flag is read as its own type, with the default this program would use without it."""
    details = [
        client.get_boolean_details("party_mode", False, CONTEXT),
        client.get_string_details("headline", "(code default)", CONTEXT),
        client.get_string_details("accent_colour", "#3a3f4b", CONTEXT),
        client.get_integer_details("pulse_seconds", 0, CONTEXT),
        client.get_object_details("banner", {"text": "(code default)"}, CONTEXT),
    ]
    for detail in details:
        if detail.error_code:
            print(
                f"{detail.flag_key} fell back to its code default: {detail.error_code} {detail.error_message or ''}",
                file=sys.stderr,
            )
    return {detail.flag_key: detail.value for detail in details}


def tick() -> None:
    try:
        response = requests.post(f"{WALL_URL}/api/report", json={**TILE, "flags": read_flags()}, timeout=5)
        if not response.ok:
            print(f"The wall answered {response.status_code}: {response.text}", file=sys.stderr)
    except requests.RequestException as error:
        print(f"Could not report to the wall: {error}", file=sys.stderr)
    except Exception as error:  # Whatever goes wrong in one round, the next one still runs.
        print(f"Could not read the flags: {error!r}", file=sys.stderr)


print(f"{TILE['language']} tile: reading flags from {ROSETTA_URL} every {INTERVAL_MS}ms", flush=True)
while True:
    tick()
    time.sleep(INTERVAL_MS / 1000)
