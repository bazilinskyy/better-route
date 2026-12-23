#!/usr/bin/env python3
"""Puts one course, a GPX file, into your Garmin Connect account, for garmin.js:

  uv run --with "garminconnect>=0.3.22,<0.4" python garmin_upload.py course.gpx ~/.garminconnect

It signs in with the saved token in that folder only (made once by a Garmin Connect login elsewhere): it never asks for
or takes a password. It uses the unofficial python-garminconnect library. Saving a course takes two requests:
import_course has Garmin read the file and saves nothing, create_course saves what was read, as a private course.
The one line it prints is JSON, {"ok": true, "id": ..., "url": ...} or {"ok": false, "error": "..."}; it never prints
the token. The library may renew the token and write it back to the folder.
"""

import json
import logging
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

GPX = "{http://www.topografix.com/GPX/1/1}"
ACTIVITY = {"cycling": 10, "running": 1, "trail_running": 6}  # the GPX track's type -> Garmin's activity type
SIGN_IN = "sign in to Garmin Connect again"


class Failed(Exception):
    pass


def described(path):
    """The course's name and Garmin's activity type, from our own GPX file."""
    root = ET.parse(path).getroot()
    name = (root.findtext(f"{GPX}trk/{GPX}name") or "").strip()
    kind = (root.findtext(f"{GPX}trk/{GPX}type") or "").strip()
    return name or "Route", ACTIVITY.get(kind, ACTIVITY["cycling"])


def clean(text):
    """A message of the library, short, and with nothing in it that looks like a token."""
    text = re.sub(r"[A-Za-z0-9_\-.=+/]{25,}", "...", " ".join(str(text).split()))
    return text[:200]


def upload(path, folder):
    if not (folder / "garmin_tokens.json").is_file():
        raise Failed(f"no Garmin Connect token in the token folder: {SIGN_IN}")
    if path.suffix.lower() != ".gpx" or not path.is_file():
        raise Failed("there is no GPX file to upload")
    name, activity = described(path)

    from garminconnect import Garmin
    g = Garmin()  # no email and no password, so it cannot sign in any other way than with the token
    g.login(tokenstore=str(folder))

    course = g.import_course(str(path))
    if not isinstance(course, dict):
        raise Failed("Garmin Connect did not read the course")
    if not course.get("courseId"):
        points = course.get("geoPoints")
        if not isinstance(points, list) or len(points) < 2:
            raise Failed("Garmin Connect found no track in the course")
        # the fields Garmin's own web page sends; its answer to the import as it is gets refused
        course = g.create_course({
            "activityTypePk": activity, "hasTurnDetectionDisabled": False, "geoPoints": points, "courseLines": [],
            "coursePoints": course.get("coursePoints") or [], "startPoint": points[0], "elapsedSeconds": None,
            "openStreetMap": False, "coordinateSystem": "WGS84", "rulePK": 2, "courseName": name,
            "matchedToSegments": False, "includeLaps": False, "hasPaceBand": False, "hasPowerGuide": False,
            "favorite": False, "speedMeterPerSecond": None, "sourceTypeId": 3,
        })
    number = course.get("courseId") if isinstance(course, dict) else None
    if not isinstance(number, int):
        return {"ok": True, "id": None, "url": None}
    return {"ok": True, "id": number, "url": f"https://connect.garmin.com/modern/course/{number}"}


def explain(e):
    """What went wrong, for the page. By the class's name, so the library need not be loaded to say it."""
    kind, text = type(e).__name__, str(e)
    if isinstance(e, Failed):
        return text
    if kind == "GarminConnectAuthenticationError":
        return f"the Garmin Connect token is missing, broken or expired: {SIGN_IN}"
    if kind == "GarminConnectTooManyRequestsError" or "API Error 429" in text:
        return "Garmin Connect has had too many requests, try again later"
    if kind == "GarminConnectConsentRequiredError":
        return "Garmin Connect refuses uploads until you give upload consent in its settings"
    if "API Error 401" in text or "API Error 403" in text:
        return f"Garmin Connect refused the token: {SIGN_IN}"
    if isinstance(e, ImportError):
        return "the garminconnect library could not be loaded"
    return f"Garmin Connect upload failed ({kind}: {clean(text)})"


def main(argv):
    logging.disable(logging.CRITICAL)  # the library logs requests and failures; only our one line is wanted
    try:
        if len(argv) != 2:
            raise Failed("usage: garmin_upload.py <course.gpx> <token folder>")
        result = upload(Path(argv[0]), Path(argv[1]).expanduser())
    except Exception as e:
        result = {"ok": False, "error": explain(e)}
    print(json.dumps(result))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
