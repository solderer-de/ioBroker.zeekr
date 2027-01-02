"""Departure schedule helpers (openzeekr PR #104 feature parity).

Pure standard library, no Android/vehicle dependency. The Kotlin rules from
openzeekr's ``DepartureSchedule`` are ported here:

- departure presets (Summer / Winter / Custom) with 16..28 degC cabin range
- per-seat heating/ventilation levels (0..3), steering-wheel heat, battery
  preheat and cabin climate blocks
- Once vs Cycle departures, cycleTimes with Monday=1 .. Sunday=7
- real upcoming anchor date in ``temporaryTime`` (avoid past/too-close rejects)
- five departure slots (1..5); disabled plans keep their slot, only deleted
  (displaySts=0) slots can be reused
- a new trip requires at least one comfort option
- V2 API calls: POST /ms-charge-manage/api/v2.0/charge/getTravelPlan and
  /setTravelPlan with SetTravelPlanRequest(command, serviceId="ZAO", setting)
"""

from __future__ import annotations

import copy
import datetime
import json
import re

WEEKDAYS = tuple(range(1, 8))
DEPARTURE_SLOTS = tuple(range(1, 6))
BOOKING_TYPE_CYCLE = 0
BOOKING_TYPE_ONCE = 1
BOOKING_TYPE_PLACEHOLDER = "2099:12:12:08:00:00"
MIN_DEPARTURE_TEMPERATURE = 16.0
MAX_DEPARTURE_TEMPERATURE = 28.0
DEFAULT_DEPARTURE_TEMPERATURE = 22.0
PRESET_TEMPERATURE = 22.5
SERVICE_ID_TRAVEL = "ZAO"
V2_URL_PREFIX = "ms-charge-manage/api/v2.0/charge/"

# seat key -> (location left-hand drive, location right-hand drive)
SEATS = {
    "front-left": (1, 2),
    "front-right": (2, 1),
    "rear-left": (3, 3),
    "rear-right": (5, 5),
    "third-left": (6, 6),
    "third-right": (8, 8),
}
HEAT_LOCATIONS = [1, 2, 3, 5]
VENTILATION_LOCATIONS = [1, 2]
DEFAULT_PRESET_SEATS = ["front-left", "front-right"]


class DepartureError(Exception):
    pass


def _now(now=None):
    if isinstance(now, datetime.datetime):
        return now.replace(tzinfo=None)
    if isinstance(now, str) and now.strip():
        text = now.strip().replace("Z", "")
        try:
            return datetime.datetime.fromisoformat(text).replace(tzinfo=None)
        except ValueError:
            pass
    return datetime.datetime.now()


def _as_int(value, default=0):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _seat_location(seat, right_hand_drive):
    lhd, rhd = SEATS[seat]
    return rhd if right_hand_drive else lhd


def _seat_for_location(location, right_hand_drive):
    for seat, (lhd, rhd) in SEATS.items():
        if (rhd if right_hand_drive else lhd) == location:
            return seat
    return None


def normalize_repeat_days(value):
    if value is None:
        return set()
    if isinstance(value, (str, int)):
        value = [value]
    days = set()
    for item in value:
        day = _as_int(item, -1)
        if day not in WEEKDAYS:
            raise DepartureError(f"repeatDays must be within 1..7 (Monday..Sunday), got {item!r}")
        days.add(day)
    return days


def normalize_time(value):
    text = str(value or "").strip()
    match = re.fullmatch(r"(\d{1,2}):(\d{2})(?::(\d{2}))?", text)
    if not match:
        raise DepartureError(f"time must use HH:MM or HH:MM:SS, got {value!r}")
    hour, minute, second = int(match.group(1)), int(match.group(2)), int(match.group(3) or 0)
    if hour > 23 or minute > 59 or second > 59:
        raise DepartureError(f"invalid time {value!r}")
    return datetime.time(hour, minute, second)


def _parse_departure_datetime(value):
    try:
        return datetime.datetime.strptime(str(value or ""), "%Y:%m:%d:%H:%M:%S")
    except ValueError:
        return None


def _format_departure_datetime(dt):
    return dt.strftime("%Y:%m:%d:%H:%M:%S")


def _next_weekly_departure(day, time, now):
    # Monday=1 .. Sunday=7 matches datetime.isoweekday().
    days_ahead = (day - now.isoweekday()) % 7
    candidate = (now + datetime.timedelta(days=days_ahead)).replace(
        hour=time.hour, minute=time.minute, second=time.second, microsecond=0
    )
    if candidate <= now:
        candidate += datetime.timedelta(days=7)
    return candidate


def next_departure_anchor(repeat_days, time, now=None):
    now = _now(now)
    if not repeat_days:
        candidate = now.replace(hour=time.hour, minute=time.minute, second=time.second, microsecond=0)
        if candidate <= now:
            candidate += datetime.timedelta(days=1)
        return _format_departure_datetime(candidate)
    candidates = [_next_weekly_departure(day, time, now) for day in repeat_days]
    return _format_departure_datetime(min(candidates))


def departure_days(plan):
    days = set()
    for entry in plan.get("cycleTimes") or []:
        if not isinstance(entry, dict):
            continue
        day = _as_int(entry.get("day"), 0)
        if _as_int(entry.get("sts"), 0) == 1 and day in WEEKDAYS:
            days.add(day)
    return days


def departure_time(plan):
    for entry in plan.get("cycleTimes") or []:
        if isinstance(entry, dict) and _as_int(entry.get("sts"), 0) == 1 and _as_int(entry.get("day"), 0) in WEEKDAYS:
            try:
                return normalize_time(entry.get("time"))
            except DepartureError:
                pass
    parsed = _parse_departure_datetime(plan.get("temporaryTime"))
    return parsed.time() if parsed else None


def is_cycle_departure(plan):
    return _as_int(plan.get("bookingType"), 0) == BOOKING_TYPE_CYCLE or bool(departure_days(plan))


def _disabled_seats(locations):
    return [{"duration": 10, "level": 1, "location": location, "sts": 0} for location in locations]


def prepare_departure_for_write(plan, now=None):
    """Fill optional blocks and recalculate the anchor time before sending."""
    now = _now(now)
    plan = copy.deepcopy(plan)
    enabled_days = departure_days(plan)
    anchor = plan.get("temporaryTime") or ""
    if enabled_days:
        time = departure_time(plan)
        if time is not None:
            anchor = next_departure_anchor(enabled_days, time, now)
    elif _as_int(plan.get("sts"), 0) == 1 and not is_cycle_departure(plan):
        once = _parse_departure_datetime(anchor)
        if once is not None and once <= now:
            anchor = next_departure_anchor(set(), once.time(), now)
        elif not anchor:
            anchor = BOOKING_TYPE_PLACEHOLDER
    plan["temporaryTime"] = anchor or BOOKING_TYPE_PLACEHOLDER
    if enabled_days:
        plan["bookingType"] = BOOKING_TYPE_CYCLE
    if not isinstance(plan.get("csSetting"), dict):
        plan["csSetting"] = {"duration": 10, "sts": 0, "temp": "22.0"}
    if not plan.get("ventiSettings"):
        plan["ventiSettings"] = _disabled_seats(VENTILATION_LOCATIONS)
    if not plan.get("heatSettings"):
        plan["heatSettings"] = _disabled_seats(HEAT_LOCATIONS)
    if not isinstance(plan.get("whlSetting"), dict):
        plan["whlSetting"] = {"duration": 10, "level": 2, "sts": 0}
    plan.setdefault("bookingType", BOOKING_TYPE_ONCE)
    plan.setdefault("preHeatSts", 0)
    plan.setdefault("displaySts", 1)
    plan.setdefault("sts", 1)
    plan.setdefault("name", "")
    return plan


def next_departure_slot(plans, pending_slots=()):
    """First free slot from 1..5; disabled plans keep their slot."""
    occupied = {
        _as_int(plan.get("btId"), 0)
        for plan in (plans or [])
        if isinstance(plan, dict) and _as_int(plan.get("displaySts"), 0) == 1
    }
    pending = {_as_int(slot, 0) for slot in (pending_slots or [])}
    for slot in DEPARTURE_SLOTS:
        if slot not in occupied and slot not in pending:
            return slot
    return None


def _parse_level_map(value, right_hand_drive, seat_list=None):
    """Return {seat_key: level} from a seat-key map, location map or list."""
    result = {}
    if isinstance(value, dict):
        for key, raw in value.items():
            seat = str(key).strip().lower()
            if seat in SEATS:
                result[seat] = _as_int(raw, 0)
                continue
            loc = _as_int(key, 0)
            seat = _seat_for_location(loc, right_hand_drive)
            if seat:
                result[seat] = _as_int(raw, 0)
            else:
                raise DepartureError(f"unknown seat {key!r}")
    elif isinstance(value, (list, tuple)) and seat_list:
        for seat in seat_list:
            if str(seat).strip().lower() in SEATS:
                result[str(seat).strip().lower()] = 3
    for seat, level in result.items():
        if seat not in SEATS:
            raise DepartureError(f"unknown seat {seat!r}")
        if not 0 <= level <= 3:
            raise DepartureError(f"seat level for {seat} must be 0..3, got {level}")
    return result


def _existing_levels(plan, key, right_hand_drive):
    levels = {}
    for entry in plan.get(key) or []:
        if not isinstance(entry, dict):
            continue
        seat = _seat_for_location(_as_int(entry.get("location"), -1), right_hand_drive)
        if seat is None:
            continue
        levels[seat] = _as_int(entry.get("level"), 0) if _as_int(entry.get("sts"), 0) == 1 else 0
    return levels


def _update_seats(existing, seats, right_hand_drive, levels):
    if not seats:
        return copy.deepcopy(existing or [])
    locations = {_seat_location(seat, right_hand_drive) for seat in seats}
    preserved = [
        copy.deepcopy(entry)
        for entry in (existing or [])
        if isinstance(entry, dict) and _as_int(entry.get("location"), -1) not in locations
    ]
    updated = []
    for seat in sorted(seats):
        location = _seat_location(seat, right_hand_drive)
        level = _as_int(levels.get(seat), 0)
        if not 0 <= level <= 3:
            raise DepartureError(f"seat level for {seat} must be 0..3, got {level}")
        previous = next(
            (
                entry
                for entry in (existing or [])
                if isinstance(entry, dict) and _as_int(entry.get("location"), -1) == location
            ),
            None,
        )
        updated.append(
            {
                "duration": _as_int(previous.get("duration"), 10) if previous else 10,
                "level": 10 if level == 0 else level,
                "location": location,
                "sts": 0 if level == 0 else 1,
            }
        )
    return preserved + updated


def _as_bool(value, default=False):
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    return str(value).strip().lower() in ("1", "true", "yes", "on", "ja")


def build_departure_plan(request, existing=None, now=None, slot=None):
    """Build a complete BookingTravelSetting from a friendly request.

    Supports ``preset`` (summer/winter/custom) or explicit comfort fields. On
    edit, unedited timing and comfort blocks are preserved (PR #104 behavior).
    """
    request = request or {}
    existing = existing if isinstance(existing, dict) else None
    now = _now(now)
    right_hand_drive = _as_bool(
        request.get("rightHandDrive", (request.get("equipment") or {}).get("rightHandDrive")), False
    )

    if existing:
        plan = copy.deepcopy(existing)
        time = normalize_time(request["time"]) if request.get("time") else departure_time(existing)
        repeat_days = (
            normalize_repeat_days(request["repeatDays"])
            if "repeatDays" in request and request.get("repeatDays") is not None
            else departure_days(existing)
        )
        if time is None:
            raise DepartureError("existing departure has no readable time")
        timing_unchanged = time == departure_time(existing) and repeat_days == departure_days(existing)
        preserved_temporary_time = existing.get("temporaryTime") or ""
        preserved_cycle_times = copy.deepcopy(existing.get("cycleTimes") or [])
    else:
        plan = {
            "btId": _as_int(request.get("btId"), slot or 0),
            "name": str(request.get("name") or "Abfahrt").strip() or "Abfahrt",
            "sts": 1,
            "displaySts": 1,
            "preHeatSts": 0,
            "cycleTimes": [],
            "temporaryTime": "",
            "bookingType": BOOKING_TYPE_ONCE,
        }
        if not request.get("time"):
            raise DepartureError("time is required for a new departure plan")
        time = normalize_time(request["time"])
        repeat_days = normalize_repeat_days(request.get("repeatDays"))
        timing_unchanged = False
        preserved_temporary_time = ""
        preserved_cycle_times = []

    if request.get("name") is not None:
        name = str(request.get("name") or "").strip()
        if not name:
            raise DepartureError("name must not be empty")
        plan["name"] = name
    elif existing and not plan.get("name"):
        plan["name"] = "Abfahrt"

    if request.get("sts") is not None or request.get("enabled") is not None:
        enabled = _as_bool(request.get("sts", request.get("enabled")), True)
        plan["sts"] = 1 if enabled else 0
    else:
        plan.setdefault("sts", 1)
    plan["displaySts"] = 1
    if slot is not None:
        plan["btId"] = _as_int(slot)

    repeat_provided = "repeatDays" in request and request.get("repeatDays") is not None
    plan["bookingType"] = BOOKING_TYPE_ONCE if not repeat_days else BOOKING_TYPE_CYCLE
    time_text = time.strftime("%H:%M:%S")
    if existing and timing_unchanged and not repeat_provided and request.get("time") is None:
        plan["cycleTimes"] = preserved_cycle_times
        plan["temporaryTime"] = preserved_temporary_time
    else:
        plan["cycleTimes"] = [
            {"day": day, "sts": 1 if day in repeat_days else 0, "time": time_text} for day in WEEKDAYS
        ]
        plan["temporaryTime"] = next_departure_anchor(repeat_days, time, now)

    # ---- comfort block (presets / explicit fields) ----
    equipment = request.get("equipment") if isinstance(request.get("equipment"), dict) else {}
    preset = str(request.get("preset") or "").strip().lower()
    if preset not in ("", "custom", "summer", "winter"):
        raise DepartureError("preset must be summer, winter or custom")
    if preset == "":
        preset = "custom"

    equipment_climate = _as_bool(equipment.get("climate"), True)
    equipment_steering = _as_bool(equipment.get("steeringHeat"), True)

    existing_heat = _existing_levels(existing or {}, "heatSettings", right_hand_drive)
    existing_vent = _existing_levels(existing or {}, "ventiSettings", right_hand_drive)

    # piece together starting comfort state
    if preset == "custom":
        existing_cs = (existing or {}).get("csSetting") if isinstance((existing or {}).get("csSetting"), dict) else {}
        start = {
            "climateEnabled": _as_int(existing_cs.get("sts"), 0) == 1,
            "temperature": DEFAULT_DEPARTURE_TEMPERATURE,
            "steeringHeat": _as_int(((existing or {}).get("whlSetting") or {}).get("sts"), 0) == 1,
            "batteryMaintenance": _as_int((existing or {}).get("preHeatSts"), 0) == 1,
            "heatingLevels": existing_heat,
            "ventilationLevels": existing_vent,
        }
        if existing:
            raw_temp = existing_cs.get("temp")
            try:
                parsed_temp = float(str(raw_temp).replace(",", "."))
                if MIN_DEPARTURE_TEMPERATURE <= parsed_temp <= MAX_DEPARTURE_TEMPERATURE:
                    start["temperature"] = parsed_temp
            except (TypeError, ValueError):
                pass
    else:
        # summer / winter preset defaults (PR #104)
        preset_heat_seats = equipment.get("heatedSeats")
        preset_vent_seats = equipment.get("ventilatedSeats")
        if isinstance(preset_heat_seats, dict):
            preset_heat_seats = list(preset_heat_seats.keys())
        if isinstance(preset_vent_seats, dict):
            preset_vent_seats = list(preset_vent_seats.keys())
        if not isinstance(preset_heat_seats, (list, tuple)):
            preset_heat_seats = DEFAULT_PRESET_SEATS
        if not isinstance(preset_vent_seats, (list, tuple)):
            preset_vent_seats = DEFAULT_PRESET_SEATS
        start = {
            "climateEnabled": equipment_climate,
            "temperature": PRESET_TEMPERATURE,
            "steeringHeat": bool(preset == "winter" and equipment_steering),
            "batteryMaintenance": False,
            "heatingLevels": {
                str(seat).lower(): (3 if preset == "winter" else 0)
                for seat in preset_heat_seats
                if str(seat).lower() in SEATS
            },
            "ventilationLevels": {
                str(seat).lower(): (3 if preset == "summer" else 0)
                for seat in preset_vent_seats
                if str(seat).lower() in SEATS
            },
        }

    if "climate" in request or "climateEnabled" in request:
        start["climateEnabled"] = _as_bool(request.get("climate", request.get("climateEnabled")))
    if "temperature" in request and request.get("temperature") is not None:
        try:
            temp = float(str(request.get("temperature")).replace(",", "."))
        except (TypeError, ValueError) as exc:
            raise DepartureError(f"invalid temperature {request.get('temperature')!r}") from exc
        if not MIN_DEPARTURE_TEMPERATURE <= temp <= MAX_DEPARTURE_TEMPERATURE:
            raise DepartureError(
                f"temperature must be within {MIN_DEPARTURE_TEMPERATURE}..{MAX_DEPARTURE_TEMPERATURE} degC"
            )
        start["temperature"] = temp
    if "steeringHeat" in request or "steeringWheelHeating" in request:
        start["steeringHeat"] = _as_bool(request.get("steeringHeat", request.get("steeringWheelHeating")))
    if "batteryMaintenance" in request or "batteryPreheat" in request or "preheat" in request:
        start["batteryMaintenance"] = _as_bool(
            request.get("batteryMaintenance", request.get("batteryPreheat", request.get("preheat")))
        )
    if "seatHeating" in request or "heating" in request:
        raw_heat = request.get("seatHeating", request.get("heating"))
        parsed_heat = _parse_level_map(raw_heat, right_hand_drive)
        start["heatingLevels"].update(parsed_heat)
    if "seatVentilation" in request or "ventilation" in request:
        raw_vent = request.get("seatVentilation", request.get("ventilation"))
        parsed_vent = _parse_level_map(raw_vent, right_hand_drive)
        start["ventilationLevels"].update(parsed_vent)

    # Which seats belong to the payload: equipment lists (if any), otherwise
    # keys named in the level maps, otherwise existing plans' seats.
    def seat_scope(equipment_value, levels, existing_levels, locations):
        if isinstance(equipment_value, (list, tuple)):
            return {str(seat).strip().lower() for seat in equipment_value if str(seat).strip().lower() in SEATS}
        if levels:
            return set(levels.keys())
        if existing:
            return set(existing_levels.keys())
        return {
            seat
            for seat in SEATS
            if _seat_location(seat, right_hand_drive) in locations and seat in DEFAULT_PRESET_SEATS
        }

    heat_scope = seat_scope(equipment.get("heatedSeats"), start["heatingLevels"], existing_heat, HEAT_LOCATIONS)
    vent_scope = seat_scope(
        equipment.get("ventilatedSeats"),
        start["ventilationLevels"],
        existing_vent,
        VENTILATION_LOCATIONS,
    )
    # Explicit seat maps may name seats beyond the equipment lists.
    if "seatHeating" in request or "heating" in request:
        heat_scope |= set(start["heatingLevels"].keys())
    if "seatVentilation" in request or "ventilation" in request:
        vent_scope |= set(start["ventilationLevels"].keys())

    if not equipment_climate:
        start["climateEnabled"] = False
    if not equipment_steering:
        start["steeringHeat"] = False

    has_comfort = (
        start["climateEnabled"]
        or start["batteryMaintenance"]
        or start["steeringHeat"]
        or any(level > 0 for level in start["heatingLevels"].values())
        or any(level > 0 for level in start["ventilationLevels"].values())
    )
    if existing is None and not has_comfort:
        raise DepartureError("a new departure needs at least one comfort option")

    previous_cs = plan.get("csSetting") if isinstance(plan.get("csSetting"), dict) else {}
    plan["csSetting"] = {
        "duration": _as_int(previous_cs.get("duration"), 10),
        "sts": 1 if start["climateEnabled"] else 0,
        "temp": f"{float(start['temperature']):.1f}",
    }
    plan["preHeatSts"] = 1 if start["batteryMaintenance"] else 0
    plan["ventiSettings"] = _update_seats(
        plan.get("ventiSettings"), vent_scope, right_hand_drive, start["ventilationLevels"]
    )
    plan["heatSettings"] = _update_seats(
        plan.get("heatSettings"), heat_scope, right_hand_drive, start["heatingLevels"]
    )
    previous_whl = plan.get("whlSetting") if isinstance(plan.get("whlSetting"), dict) else {}
    plan["whlSetting"] = {
        "duration": _as_int(previous_whl.get("duration"), 10),
        "level": _as_int(previous_whl.get("level"), 2) or 2,
        "sts": 1 if start["steeringHeat"] else 0,
    }
    return prepare_departure_for_write(plan, now=now)


def filter_visible_plans(plans):
    return [
        plan
        for plan in (plans or [])
        if isinstance(plan, dict) and _as_int(plan.get("displaySts"), 1) == 1
    ]


def api_get_plans(client, vin):
    """V2 travel plan list (POST getTravelPlan, empty body)."""
    from zeekr_ev_api import network  # type: ignore

    url = f"{client.region_login_server}{V2_URL_PREFIX}getTravelPlan"
    response = network.appSignedPost(
        client,
        url,
        None,
        extra_headers={"X-VIN": client._get_encrypted_vin(vin)},
    )
    if not isinstance(response, dict):
        raise DepartureError("invalid travel plan response")
    code = str(response.get("code") or "")
    if not (
        response.get("success")
        or code in ("0", "000000", "")
        or (response.get("data") is not None and not response.get("msg"))
    ):
        raise DepartureError(str(response.get("msg") or response.get("message") or f"API code {code}"))
    data = response.get("data") or []
    if not isinstance(data, list):
        raise DepartureError("travel plan response is not a list")
    return [plan for plan in data if isinstance(plan, dict)]


def api_set_plan(client, vin, command, setting):
    from zeekr_ev_api import network  # type: ignore

    url = f"{client.region_login_server}{V2_URL_PREFIX}setTravelPlan"
    body = {"command": command, "serviceId": SERVICE_ID_TRAVEL, "setting": setting}
    response = network.appSignedPost(
        client,
        url,
        json.dumps(body, separators=(",", ":")),
        extra_headers={"X-VIN": client._get_encrypted_vin(vin)},
    )
    if not isinstance(response, dict):
        raise DepartureError("invalid travel plan response")
    data = response.get("data") if isinstance(response.get("data"), dict) else {}
    session_id = data.get("sessionId") or response.get("sessionId")
    code = str(response.get("code") or "")
    if not (response.get("success") or session_id or code in ("0", "000000")):
        raise DepartureError(str(response.get("msg") or response.get("message") or f"API code {code}"))
    return {"sessionId": session_id, "response": response}


def list_departures(client, vin):
    return filter_visible_plans(api_get_plans(client, vin))


def save_departure(client, vin, request, now=None):
    request = request or {}
    plans = api_get_plans(client, vin)
    visible = filter_visible_plans(plans)
    bt_id = _as_int(request.get("btId"), 0)
    command = str(request.get("command") or ("edit" if bt_id else "start")).strip().lower()
    if command in ("create", "new"):
        command = "start"
    if command in ("update", "save"):
        command = "edit"
    if command == "start":
        slot = next_departure_slot(visible)
        if slot is None:
            raise DepartureError("All five departure schedule slots are in use")
        plan = build_departure_plan(request, existing=None, now=now, slot=slot)
        api_set_plan(client, vin, "start", plan)
        return {"ok": True, "command": "start", "slot": slot, "plan": plan}
    if command == "edit":
        if bt_id <= 0:
            raise DepartureError("btId is required for editing a departure plan")
        existing = next(
            (plan for plan in plans if _as_int(plan.get("btId"), 0) == bt_id and isinstance(plan, dict)),
            None,
        )
        if existing is None:
            raise DepartureError(f"departure plan with btId {bt_id} not found")
        if _as_int(existing.get("displaySts"), 1) != 1:
            raise DepartureError(f"departure plan with btId {bt_id} is deleted")
        enable_requested = request.get("enabled") is not None and _as_bool(request.get("enabled"))
        if enable_requested:
            # Re-enabling a once trip in the past moves it to its next occurrence
            # (prepare_departure_for_write handles this).
            request = dict(request)
            request["sts"] = 1
        plan = build_departure_plan(request, existing=existing, now=now)
        api_set_plan(client, vin, "edit", plan)
        return {"ok": True, "command": "edit", "btId": bt_id, "plan": plan}
    if command == "stop":
        if bt_id <= 0:
            raise DepartureError("btId is required for deleting a departure plan")
        existing = next(
            (plan for plan in plans if _as_int(plan.get("btId"), 0) == bt_id and isinstance(plan, dict)),
            None,
        )
        if existing is None:
            raise DepartureError(f"departure plan with btId {bt_id} not found")
        setting = copy.deepcopy(existing)
        setting["sts"] = 0
        setting["displaySts"] = 0
        api_set_plan(client, vin, "stop", setting)
        return {"ok": True, "command": "stop", "btId": bt_id}
    raise DepartureError(f"unsupported departure command {request.get('command')!r}")


def handle_departure_action(action, payload, client=None):
    payload = payload or {}
    if action == "departure_plans":
        vin = payload.get("vin") or ""
        if not vin:
            raise DepartureError("vin is required")
        plans = list_departures(client, vin)
        active = [plan for plan in plans if _as_int(plan.get("sts"), 0) == 1]
        return {"ok": True, "plans": plans, "active": active, "freeSlot": next_departure_slot(plans)}
    if action == "departure_save":
        vin = payload.get("vin") or ""
        if not vin:
            raise DepartureError("vin is required")
        request = payload.get("request") if isinstance(payload.get("request"), dict) else payload
        result = save_departure(client, vin, request, now=payload.get("now"))
        result["plans"] = list_departures(client, vin)
        return result
    if action == "departure_delete":
        vin = payload.get("vin") or ""
        if not vin:
            raise DepartureError("vin is required")
        request = {"btId": payload.get("btId"), "command": "stop"}
        result = save_departure(client, vin, request, now=payload.get("now"))
        result["plans"] = list_departures(client, vin)
        return result
    raise DepartureError(f"unknown departure action: {action}")
