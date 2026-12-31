#!/usr/bin/env python3
"""FGAA Remote Console CLI (single-file, zero external dependencies, Python 3.8+).

Recommended client for interacting with the FGAA P4-7 Agent Console API
(http://<host>:12702). Supports:
  - Zero-token same-LAN IP+Wi-Fi bound sessions (after visiting /agent/connect?token=...)
  - Explicit Authorization: Bearer <token> (--token or FGAA_TOKEN)
  - Path-token URLs (/agent/s/<token>) passed via --url or FGAA_URL
  - Automatic optimistic-lock epoch lookup (controlEpoch / sceneEpoch / runConfigRevision)
  - One-step battle config validate+stage / validate+draft, PNG screenshot saving,
    receipt waiting (--wait), long-poll event watching, and --json output for scripts/AI agents.

Security note: this script never embeds plaintext tokens when downloaded from FGAA.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

CLI_VERSION = "1.0.0"
DEFAULT_BASE_URL = "__FGAA_DEFAULT_BASE_URL__"
CONFIG_DIR = Path.home() / ".config" / "fgaa-cli"
CONFIG_FILE = CONFIG_DIR / "config.json"


def _configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def _default_base_url() -> str:
    if DEFAULT_BASE_URL and DEFAULT_BASE_URL != "__FGAA_DEFAULT_" + "BASE_URL__":
        return DEFAULT_BASE_URL.rstrip("/")
    return "http://127.0.0.1:12702"


def _load_config() -> Dict[str, Any]:
    try:
        if CONFIG_FILE.is_file():
            raw = CONFIG_FILE.read_text(encoding="utf-8")
            data = json.loads(raw)
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def _save_config(data: Dict[str, Any]) -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    tmp_path = CONFIG_FILE.with_suffix(".tmp")
    tmp_path.write_text(payload, encoding="utf-8")
    try:
        os.chmod(tmp_path, 0o600)
    except Exception:
        pass
    os.replace(tmp_path, CONFIG_FILE)
    try:
        os.chmod(CONFIG_FILE, 0o600)
    except Exception:
        pass


def parse_target_url(raw_url: str) -> Tuple[str, Optional[str]]:
    """Normalizes a base URL, /agent/connect?token=..., or /agent/s/<token> URL.

    Returns (origin_base_url, extracted_token_or_none).
    """
    text = raw_url.strip()
    if not text:
        return _default_base_url(), None
    if "://" not in text:
        text = "http://" + text
    parsed = urllib.parse.urlsplit(text)
    if not parsed.scheme or not parsed.netloc:
        raise ValueError(f"Invalid URL: {raw_url}")
    origin = f"{parsed.scheme}://{parsed.netloc}"

    extracted_token: Optional[str] = None
    qs = urllib.parse.parse_qs(parsed.query)
    if qs.get("token"):
        tok = qs["token"][0].strip()
        if tok:
            extracted_token = tok

    parts = [p for p in parsed.path.split("/") if p]
    if len(parts) >= 3 and parts[0] == "agent" and parts[1] == "s":
        tok = urllib.parse.unquote(parts[2]).strip()
        if tok and not extracted_token:
            extracted_token = tok

    return origin.rstrip("/"), extracted_token


class CliError(Exception):
    def __init__(
        self,
        message: str,
        *,
        exit_code: int = 1,
        status_code: Optional[int] = None,
        payload: Any = None,
    ) -> None:
        super().__init__(message)
        self.exit_code = exit_code
        self.status_code = status_code
        self.payload = payload


class FgaaClient:
    def __init__(
        self,
        base_url: str,
        token: Optional[str] = None,
        instance_id: Optional[str] = None,
        timeout: float = 30.0,
        use_proxy: bool = False,
    ) -> None:
        origin, url_token = parse_target_url(base_url)
        self.base_url = origin
        self.token = (token or url_token or "").strip() or None
        self.instance_id = (instance_id or "").strip() or None
        self.timeout = timeout
        self.use_proxy = use_proxy
        self._opener = (
            urllib.request.build_opener()
            if use_proxy
            else urllib.request.build_opener(urllib.request.ProxyHandler({}))
        )

    def _build_url(self, path: str, query: Optional[Dict[str, Any]] = None) -> str:
        if path.startswith("http://") or path.startswith("https://"):
            url = path
        elif path.startswith("/agent/") or path == "/agent":
            url = self.base_url + path
        else:
            rel = path.lstrip("/")
            url = f"{self.base_url}/agent/api/v1/{rel}"

        if query:
            pairs: List[Tuple[str, str]] = []
            for k, v in query.items():
                if v is None:
                    continue
                if isinstance(v, bool):
                    pairs.append((k, "true" if v else "false"))
                else:
                    s = str(v)
                    if s != "":
                        pairs.append((k, s))
            if pairs:
                sep = "&" if "?" in url else "?"
                url = url + sep + urllib.parse.urlencode(pairs)
        return url

    def request(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Dict[str, Any]] = None,
        json_body: Any = None,
        raw_body: Optional[bytes] = None,
        content_type: Optional[str] = None,
        accept: Optional[str] = None,
        timeout: Optional[float] = None,
        include_auth: bool = True,
    ) -> Tuple[int, Dict[str, str], bytes]:
        url = self._build_url(path, query)
        headers: Dict[str, str] = {
            "User-Agent": f"fgaa-cli/{CLI_VERSION}",
        }
        if accept:
            headers["Accept"] = accept
        if include_auth and self.token:
            headers["Authorization"] = f"Bearer {self.token}"

        data: Optional[bytes] = raw_body
        if json_body is not None:
            data = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = content_type or "application/json; charset=utf-8"
        elif raw_body is not None and content_type:
            headers["Content-Type"] = content_type

        req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
        eff_timeout = self.timeout if timeout is None else timeout
        try:
            with self._opener.open(req, timeout=eff_timeout) as resp:
                resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                return resp.status, resp_headers, resp.read()
        except urllib.error.HTTPError as err:
            body_bytes = b""
            try:
                body_bytes = err.read()
            except Exception:
                pass
            payload: Any = None
            text = body_bytes.decode("utf-8", errors="replace").strip()
            if text:
                try:
                    payload = json.loads(text)
                except Exception:
                    payload = text
            msg = f"HTTP {err.code}"
            if isinstance(payload, dict):
                err_code = payload.get("error") or payload.get("code")
                err_msg = payload.get("message")
                if err_code and err_msg:
                    msg = f"HTTP {err.code} [{err_code}]: {err_msg}"
                elif err_code:
                    msg = f"HTTP {err.code} [{err_code}]"
                elif err_msg:
                    msg = f"HTTP {err.code}: {err_msg}"
            elif isinstance(payload, str) and payload:
                msg = f"HTTP {err.code}: {payload[:300]}"
            raise CliError(msg, exit_code=2, status_code=err.code, payload=payload) from None
        except urllib.error.URLError as err:
            raise CliError(
                f"Connection failed ({self.base_url}): {err.reason}",
                exit_code=3,
            ) from None
        except TimeoutError:
            raise CliError(
                f"Request timed out after {eff_timeout}s ({url})",
                exit_code=3,
            ) from None

    def request_json(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Dict[str, Any]] = None,
        json_body: Any = None,
        raw_body: Optional[bytes] = None,
        content_type: Optional[str] = None,
        timeout: Optional[float] = None,
    ) -> Tuple[int, Dict[str, str], Any]:
        status, headers, raw = self.request(
            method,
            path,
            query=query,
            json_body=json_body,
            raw_body=raw_body,
            content_type=content_type,
            accept="application/json",
            timeout=timeout,
        )
        if not raw:
            return status, headers, {}
        text = raw.decode("utf-8", errors="replace")
        try:
            return status, headers, json.loads(text)
        except Exception:
            return status, headers, text

    def get_status(self) -> Dict[str, Any]:
        _, _, data = self.request_json("GET", "status", query={"instanceId": self.instance_id})
        if not isinstance(data, dict):
            raise CliError("Unexpected non-JSON response from /status", exit_code=2, payload=data)
        return data

    def fetch_epochs(self) -> Dict[str, Any]:
        st = self.get_status()
        snap = st.get("snapshot") if isinstance(st.get("snapshot"), dict) else {}
        epochs = snap.get("epochs") if isinstance(snap.get("epochs"), dict) else {}
        active_modal = snap.get("activeModal") if isinstance(snap.get("activeModal"), dict) else None
        watchdog = snap.get("watchdogStall") if isinstance(snap.get("watchdogStall"), dict) else None
        scene_epoch = epochs.get("sceneEpoch", 0)
        if active_modal and isinstance(active_modal.get("sceneEpoch"), int):
            scene_epoch = active_modal["sceneEpoch"]
        elif watchdog and isinstance(watchdog.get("sceneEpoch"), int):
            scene_epoch = watchdog["sceneEpoch"]
        return {
            "controlEpoch": epochs.get("controlEpoch", 0),
            "sceneEpoch": scene_epoch,
            "runConfigRevision": epochs.get("runConfigRevision", 0),
            "connectionGeneration": epochs.get("connectionGeneration", 0),
        }

    def wait_receipt(self, command_id: str, timeout_secs: float = 15.0) -> Dict[str, Any]:
        deadline = time.monotonic() + max(0.5, timeout_secs)
        last: Dict[str, Any] = {}
        while True:
            _, _, rec = self.request_json(
                "GET",
                f"receipts/{urllib.parse.quote(command_id, safe='')}",
                query={"instanceId": self.instance_id},
            )
            if isinstance(rec, dict):
                last = rec
                status_val = str(rec.get("status", "")).lower()
                if status_val in ("acknowledged", "applied", "completed", "rejected", "failed", "expired", "cancelled"):
                    return rec
            if time.monotonic() >= deadline:
                return last
            time.sleep(0.3)


def _obs_value(obj: Any) -> Any:
    if isinstance(obj, dict) and "value" in obj:
        return obj["value"]
    return obj


def _control_state_text(cs: Any) -> str:
    if isinstance(cs, dict):
        state = cs.get("state", "unknown")
        extra = [f"{k}={v}" for k, v in cs.items() if k != "state" and v is not None]
        return f"{state} ({', '.join(extra)})" if extra else str(state)
    return str(cs)


def _print_json(data: Any) -> None:
    print(json.dumps(data, ensure_ascii=False, indent=2))


def _load_json_input(inline: Optional[str], file_path: Optional[str], label: str) -> Tuple[str, Any]:
    if inline is not None and file_path is not None:
        raise CliError(f"Specify either inline {label} or --file, not both.")
    if file_path is not None:
        if file_path == "-":
            raw = sys.stdin.read()
        else:
            try:
                raw = Path(file_path).read_text(encoding="utf-8")
            except OSError as err:
                raise CliError(f"Failed to read {file_path}: {err}") from None
    elif inline is not None:
        raw = inline
    else:
        raise CliError(f"Missing {label}: pass --patch/--body or --file.")
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as err:
        raise CliError(f"Invalid JSON in {label}: {err}") from None
    return raw, parsed


def _emit(args: argparse.Namespace, data: Any, summary_fn: Any = None) -> None:
    if getattr(args, "json", False) or summary_fn is None:
        _print_json(data)
    else:
        summary_fn(data)


def _print_status_summary(data: Dict[str, Any]) -> None:
    snap = data.get("snapshot") if isinstance(data.get("snapshot"), dict) else {}
    epochs = snap.get("epochs") if isinstance(snap.get("epochs"), dict) else {}
    print(f"Instance      : {data.get('instanceId')} (role={data.get('role')})")
    print(
        f"Connection    : connected={data.get('connected')} running={data.get('running')} "
        f"resourceLoaded={data.get('resourceLoaded')} controller={data.get('controllerKind')}"
    )
    print(f"Run Status    : {snap.get('status')} | control={_control_state_text(snap.get('controlState'))}")
    if snap.get("runId") or snap.get("mode"):
        print(f"Active Run    : runId={snap.get('runId')} mode={snap.get('mode')}")
    runs = _obs_value(snap.get("completedRuns"))
    refills = _obs_value(snap.get("refillsConsumed"))
    ap = _obs_value(snap.get("currentAp"))
    wave = _obs_value(snap.get("currentWave"))
    turn = _obs_value(snap.get("currentTurn"))
    print(f"Progress      : runs={runs} refills={refills} ap={ap} wave={wave} turn={turn}")
    print(
        f"Epochs        : control={epochs.get('controlEpoch')} scene={epochs.get('sceneEpoch')} "
        f"configRev={epochs.get('runConfigRevision')} connGen={epochs.get('connectionGeneration')} "
        f"boundary={epochs.get('boundarySeq')}"
    )
    sq_policy = data.get("sqPolicy") if isinstance(data.get("sqPolicy"), dict) else {}
    print(
        f"Safety        : allowSqRefill={sq_policy.get('allowSqRefill')} "
        f"fallbackInputEnabled={data.get('fallbackInputEnabled')}"
    )
    if snap.get("activeModal"):
        m = snap["activeModal"]
        print(
            f"Active Modal  : type={m.get('modalType')} sceneEpoch={m.get('sceneEpoch')} "
            f"stalled={m.get('stallSeconds')}s title={m.get('title')}"
        )
    if snap.get("watchdogStall"):
        w = snap["watchdogStall"]
        print(
            f"WatchdogStall : reason={w.get('reason')} sceneEpoch={w.get('sceneEpoch')} "
            f"stalled={w.get('stallSeconds')}s screen={w.get('lastScreen')}"
        )
    dh = _obs_value(snap.get("deviceHealth"))
    if isinstance(dh, dict):
        print(
            f"Device Health : screenOn={dh.get('screenOn')} locked={dh.get('keyguardLocked')} "
            f"displayId={dh.get('displayId')} blackFrame={dh.get('blackFrameDetected')} "
            f"screensaver={dh.get('screensaverActive')}"
        )


def _print_presets_summary(data: Any) -> None:
    items = data.get("presets", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
    if not items:
        print("(no local battle presets)")
        return
    for p in items:
        opts = p.get("launcherOptions") if isinstance(p.get("launcherOptions"), dict) else {}
        runs_part = (
            f"runs={opts.get('limit_runs')}"
            if opts.get("should_limit_runs")
            else "runs=unlimited"
        )
        refill_part = f"refill={opts.get('refill_resource', 'none')}({opts.get('refill_count', 0)})"
        srv = p.get("server") or "-"
        print(f"- {p.get('presetId')} | {p.get('name')} [{srv}] | {refill_part} | {runs_part}")


def _print_traces_summary(data: Any) -> None:
    items = data.get("traces", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
    if not items:
        print("(no recent battle traces)")
        return
    for t in items:
        print(
            f"- {t.get('runId')} #{t.get('runIndex')} outcome={t.get('outcome')} "
            f"turns={t.get('turnsActual')} skills={len(t.get('skillsExecuted') or [])} "
            f"anomalies={len(t.get('anomalies') or [])} snapshots={len(t.get('availableSnapshots') or [])}"
        )


def _print_screen_summary(data: Dict[str, Any]) -> None:
    print(
        f"Instance={data.get('instanceId')} connected={data.get('connected')} running={data.get('running')} "
        f"screen={data.get('screen')} kind={data.get('screenKind')} mode={data.get('detectedMode')} "
        f"skipAvailable={data.get('skipButtonAvailable')}"
    )
    entries = data.get("questEntries") or []
    if entries:
        print("Quest Entries:")
        for idx, q in enumerate(entries):
            print(
                f"  [{idx}] {q.get('title')} ap={q.get('apCost')} "
                f"center=({q.get('centerX')}, {q.get('centerY')}) "
                f"remaining={q.get('remainingCount')} raidHp={q.get('raidRemainingHp')}"
            )


def _print_action_summary(data: Any) -> None:
    if isinstance(data, dict):
        cmd_id = data.get("commandId") or (data.get("receipt") or {}).get("commandId")
        status = data.get("status") or (data.get("receipt") or {}).get("status")
        msg = data.get("message") or data.get("detail")
        parts = []
        if status is not None:
            parts.append(f"status={status}")
        if cmd_id:
            parts.append(f"commandId={cmd_id}")
        if msg:
            parts.append(f"message={msg}")
        if parts:
            print(" ".join(parts))
            return
    _print_json(data)


# ============================================================================
# Subcommand Handlers
# ============================================================================


def cmd_connect(client: FgaaClient, args: argparse.Namespace) -> None:
    target = args.target or args.url or client.base_url
    origin, url_token = parse_target_url(target)
    token = (args.token or url_token or client.token or "").strip()
    if not token:
        raise CliError("Missing token. Pass a /agent/connect?token=... URL or --token <token>.")

    connect_client = FgaaClient(
        origin,
        token=token,
        instance_id=client.instance_id,
        timeout=client.timeout,
        use_proxy=client.use_proxy,
    )
    _, _, data = connect_client.request_json(
        "GET",
        "/agent/connect",
        query={"token": token},
    )

    cfg = _load_config()
    cfg["baseUrl"] = origin
    if args.instance:
        cfg["instanceId"] = args.instance
    if args.save_token:
        cfg["token"] = token
    else:
        cfg.pop("token", None)
    _save_config(cfg)

    if args.json:
        _print_json({"savedConfig": str(CONFIG_FILE), "tokenSaved": bool(args.save_token), "connect": data})
    else:
        bound_ip = data.get("boundIp") if isinstance(data, dict) else None
        net_label = data.get("networkLabel") if isinstance(data, dict) else None
        print(f"Connected to {origin}")
        print(f"Bound IP      : {bound_ip or '(not bound — use --token / FGAA_TOKEN or --save-token)'}")
        if net_label:
            print(f"Network       : {net_label}")
        print(f"Saved config  : {CONFIG_FILE} (tokenSaved={bool(args.save_token)})")


def cmd_manual(client: FgaaClient, args: argparse.Namespace) -> None:
    _, _, raw = client.request(
        "GET",
        "/agent/manual",
        query={"lang": args.lang, "instanceId": client.instance_id},
        accept="text/markdown",
    )
    sys.stdout.write(raw.decode("utf-8", errors="replace"))


def cmd_openapi(client: FgaaClient, args: argparse.Namespace) -> None:
    _, _, data = client.request_json("GET", "/agent/openapi.json", query={"lang": args.lang})
    _print_json(data)


def cmd_status(client: FgaaClient, args: argparse.Namespace) -> None:
    data = client.get_status()
    _emit(args, data, _print_status_summary)


def cmd_screen(client: FgaaClient, args: argparse.Namespace) -> None:
    _, _, data = client.request_json("GET", "screen", query={"instanceId": client.instance_id})
    _emit(args, data, _print_screen_summary if isinstance(data, dict) else None)


def cmd_presets(client: FgaaClient, args: argparse.Namespace) -> None:
    _, _, data = client.request_json("GET", "presets")
    _emit(args, data, _print_presets_summary)


def cmd_preset(client: FgaaClient, args: argparse.Namespace) -> None:
    pid = urllib.parse.quote(args.preset_id, safe="")
    _, _, data = client.request_json("GET", f"presets/{pid}")
    _print_json(data)


def cmd_preset_options(client: FgaaClient, args: argparse.Namespace) -> None:
    body: Dict[str, Any] = {}
    if args.refill_resource is not None:
        body["refillResource"] = args.refill_resource
    if args.refill_count is not None:
        body["refillCount"] = args.refill_count
    if args.wait_ap is not None:
        body["waitForApRegeneration"] = args.wait_ap
    if args.limit_runs is not None:
        body["shouldLimitRuns"] = True
        body["limitRuns"] = args.limit_runs
    if args.no_limit_runs:
        body["shouldLimitRuns"] = False
    if args.limit_mats is not None:
        body["shouldLimitMats"] = True
        body["limitMats"] = args.limit_mats
    if args.no_limit_mats:
        body["shouldLimitMats"] = False
    if args.limit_ces is not None:
        body["shouldLimitCes"] = True
        body["limitCes"] = args.limit_ces
    if args.no_limit_ces:
        body["shouldLimitCes"] = False
    if args.navigate_quest is not None:
        body["navigateQuest"] = args.navigate_quest
    if not body:
        raise CliError("No launcher option fields specified to update.")
    pid = urllib.parse.quote(args.preset_id, safe="")
    _, _, data = client.request_json("PUT", f"presets/{pid}/launcher-options", json_body=body)
    _print_json(data)


def cmd_traces(client: FgaaClient, args: argparse.Namespace) -> None:
    if args.run_id:
        rid = urllib.parse.quote(args.run_id, safe="")
        _, _, data = client.request_json("GET", f"traces/{rid}")
        _print_json(data)
    else:
        _, _, data = client.request_json("GET", "traces", query={"limit": args.limit})
        _emit(args, data, _print_traces_summary)


def cmd_trace_snapshot(client: FgaaClient, args: argparse.Namespace) -> None:
    rid = urllib.parse.quote(args.run_id, safe="")
    sid = urllib.parse.quote(args.snapshot_id, safe="")
    _, headers, raw = client.request("GET", f"traces/{rid}/snapshots/{sid}", accept="image/png")
    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(raw)
    meta = {"savedTo": str(out_path), "bytes": len(raw), "contentType": headers.get("content-type")}
    if args.json:
        _print_json(meta)
    else:
        print(f"Saved snapshot to {out_path} ({len(raw)} bytes)")


def cmd_screenshot(client: FgaaClient, args: argparse.Namespace) -> None:
    query: Dict[str, Any] = {"instanceId": client.instance_id}
    if args.fresh is not None:
        query["fresh"] = args.fresh
    _, headers, raw = client.request("GET", "screenshot", query=query, accept="image/png")
    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(raw)
    meta = {
        "savedTo": str(out_path),
        "bytes": len(raw),
        "frameSequence": headers.get("x-frame-sequence"),
        "frameAgeMs": headers.get("x-frame-age-ms"),
        "displayId": headers.get("x-display-id"),
        "captureBackend": headers.get("x-capture-backend"),
    }
    if args.json:
        _print_json(meta)
    else:
        print(
            f"Saved screenshot to {out_path} ({len(raw)} bytes) | "
            f"seq={meta['frameSequence']} ageMs={meta['frameAgeMs']} "
            f"displayId={meta['displayId']} backend={meta['captureBackend']}"
        )


def cmd_ledger(client: FgaaClient, args: argparse.Namespace) -> None:
    _, _, data = client.request_json("GET", "ledger", query={"campaignId": args.campaign})
    _print_json(data)


def cmd_incidents(client: FgaaClient, args: argparse.Namespace) -> None:
    _, _, data = client.request_json(
        "GET",
        "incidents",
        query={
            "profileId": args.profile,
            "region": args.region,
            "offset": args.offset,
            "limit": args.limit,
        },
    )
    _print_json(data)


def cmd_diag(client: FgaaClient, args: argparse.Namespace) -> None:
    _, _, data = client.request_json("GET", "diagnostics/runtime", query={"instanceId": client.instance_id})
    _print_json(data)


def cmd_settings(client: FgaaClient, args: argparse.Namespace) -> None:
    _, _, data = client.request_json(
        "GET",
        "settings/global",
        query={"instanceId": client.instance_id, "server": args.server},
    )
    _print_json(data)


def cmd_mechanics(client: FgaaClient, args: argparse.Namespace) -> None:
    qid = urllib.parse.quote(args.quest_id, safe="")
    _, _, data = client.request_json(
        "GET",
        f"quests/{qid}/mechanics",
        query={
            "region": args.region,
            "phase": args.phase,
            "enemyHash": args.enemy_hash,
            "forceRefresh": True if args.force_refresh else None,
        },
    )
    _print_json(data)


def cmd_stress_reports(client: FgaaClient, args: argparse.Namespace) -> None:
    _, _, data = client.request_json("GET", "stress-reports", query={"planId": args.plan_id})
    _print_json(data)


def cmd_receipt(client: FgaaClient, args: argparse.Namespace) -> None:
    cid = urllib.parse.quote(args.command_id, safe="")
    _, _, data = client.request_json("GET", f"receipts/{cid}", query={"instanceId": client.instance_id})
    _print_json(data)


def cmd_watch(client: FgaaClient, args: argparse.Namespace) -> None:
    after_seq = args.after
    poll_timeout = max(0, min(30, args.poll_timeout))
    req_timeout = max(client.timeout, float(poll_timeout) + 10.0)
    try:
        while True:
            _, _, data = client.request_json(
                "GET",
                "events/poll",
                query={
                    "instanceId": client.instance_id,
                    "afterSequence": after_seq,
                    "timeoutSecs": poll_timeout,
                    "types": args.types,
                },
                timeout=req_timeout,
            )
            if not isinstance(data, dict):
                _print_json(data)
                if args.once:
                    return
                continue
            if data.get("resyncRequired"):
                if args.json:
                    print(json.dumps({"resyncRequired": True, "lastSequence": data.get("lastSequence")}, ensure_ascii=False))
                else:
                    print(f"[resync_required] jumping cursor to {data.get('lastSequence')}", flush=True)
            for ev in data.get("events") or []:
                if args.json:
                    print(json.dumps(ev, ensure_ascii=False), flush=True)
                else:
                    print(
                        f"#{ev.get('eventId')} [{ev.get('observedAt')}] {ev.get('instanceId')} "
                        f"{ev.get('eventType')} code={ev.get('code')} {ev.get('summary') or ''}",
                        flush=True,
                    )
            next_seq = data.get("lastSequence")
            if isinstance(next_seq, int) and next_seq > after_seq:
                after_seq = next_seq
            if args.once:
                return
    except KeyboardInterrupt:
        return


def cmd_launch(client: FgaaClient, args: argparse.Namespace) -> None:
    body: Dict[str, Any] = {"mode": args.mode}
    if client.instance_id:
        body["instanceId"] = client.instance_id
    if args.backend:
        body["backend"] = args.backend
    if args.server:
        body["server"] = args.server
    if args.package:
        body["packageName"] = args.package
    if args.force_recreate:
        body["forceRecreate"] = True
    if args.auto_enter_terminal:
        body["autoEnterTerminal"] = True
    if args.max_wait is not None:
        body["maxWaitSecs"] = args.max_wait
    req_timeout = max(client.timeout, float((args.max_wait or 60) + 30) if args.auto_enter_terminal else client.timeout)
    _, _, data = client.request_json("POST", "launch-game", json_body=body, timeout=req_timeout)
    _print_json(data)


def cmd_release_display(client: FgaaClient, args: argparse.Namespace) -> None:
    body: Dict[str, Any] = {}
    if client.instance_id:
        body["instanceId"] = client.instance_id
    _, _, data = client.request_json("POST", "release-display", json_body=body)
    _print_json(data)


def cmd_screensaver(client: FgaaClient, args: argparse.Namespace) -> None:
    body: Dict[str, Any] = {"enabled": args.state == "on"}
    if client.instance_id:
        body["instanceId"] = client.instance_id
    _, _, data = client.request_json("POST", "display/screensaver", json_body=body)
    _print_json(data)


def cmd_start(client: FgaaClient, args: argparse.Namespace) -> None:
    body: Dict[str, Any] = {"presetId": args.preset_id}
    if client.instance_id:
        body["instanceId"] = client.instance_id
    if args.campaign:
        body["campaignId"] = args.campaign
    if args.profile:
        body["profileId"] = args.profile
    if args.region:
        body["region"] = args.region
    if args.refill is not None:
        body["refillResource"] = args.refill
    if args.refill_count is not None:
        body["refillCount"] = args.refill_count
    if args.runs is not None:
        body["shouldLimitRuns"] = True
        body["limitRuns"] = args.runs
    if args.mats is not None:
        body["shouldLimitMats"] = True
        body["limitMats"] = args.mats
    if args.ces is not None:
        body["shouldLimitCes"] = True
        body["limitCes"] = args.ces
    if args.wait_ap is not None:
        body["waitForApRegeneration"] = args.wait_ap
    if args.navigate_quest is not None:
        body["navigateQuest"] = args.navigate_quest
    if args.auto_launch:
        body["autoLaunchGame"] = True
    if args.launch_mode:
        body["launchMode"] = args.launch_mode
    if args.launch_package:
        body["launchPackageName"] = args.launch_package
    if args.override_validation_id:
        body["overridePatchValidationId"] = args.override_validation_id
    stop_conds: Dict[str, Any] = {}
    if args.runs is not None:
        stop_conds["maxRuns"] = args.runs
    if args.deadline:
        stop_conds["deadline"] = args.deadline
    if args.raid_hp is not None:
        stop_conds["raidHpThreshold"] = args.raid_hp
    if stop_conds:
        body["stopConditions"] = stop_conds

    _, _, data = client.request_json("POST", "batches/start", json_body=body)
    _print_json(data)


def cmd_adjust(client: FgaaClient, args: argparse.Namespace) -> None:
    if args.runs is None and args.refill_count is None:
        raise CliError("Specify at least one of --runs or --refill-count.")
    control_epoch = args.control_epoch
    if control_epoch is None:
        control_epoch = client.fetch_epochs()["controlEpoch"]
    body: Dict[str, Any] = {"expectedControlEpoch": control_epoch}
    if client.instance_id:
        body["instanceId"] = client.instance_id
    if args.runs is not None:
        body["limitRuns"] = args.runs
    if args.refill_count is not None:
        body["refillCount"] = args.refill_count
    if args.reason:
        body["reason"] = args.reason
    _, _, data = client.request_json("POST", "batches/active/adjust", json_body=body)
    _print_json(data)


def _run_control_action(client: FgaaClient, args: argparse.Namespace, slug: str) -> None:
    control_epoch = args.control_epoch
    if control_epoch is None:
        control_epoch = client.fetch_epochs()["controlEpoch"]
    body: Dict[str, Any] = {"expectedControlEpoch": control_epoch}
    if client.instance_id:
        body["instanceId"] = client.instance_id
    if args.idempotency_key:
        body["idempotencyKey"] = args.idempotency_key
    _, _, data = client.request_json("POST", f"actions/{slug}", json_body=body)
    if args.wait and isinstance(data, dict):
        cmd_id = data.get("commandId") or (data.get("receipt") or {}).get("commandId")
        if cmd_id:
            data = {"response": data, "receipt": client.wait_receipt(str(cmd_id), args.wait_timeout)}
    _emit(args, data, _print_action_summary)


def cmd_recovery(client: FgaaClient, args: argparse.Namespace) -> None:
    control_epoch = args.control_epoch
    scene_epoch = args.scene_epoch
    if control_epoch is None or scene_epoch is None:
        ep = client.fetch_epochs()
        if control_epoch is None:
            control_epoch = ep["controlEpoch"]
        if scene_epoch is None:
            scene_epoch = ep["sceneEpoch"]
    body: Dict[str, Any] = {
        "action": args.action,
        "expectedControlEpoch": control_epoch,
        "expectedSceneEpoch": scene_epoch,
    }
    if client.instance_id:
        body["instanceId"] = client.instance_id
    if args.button_index is not None:
        body["buttonIndex"] = args.button_index
    _, _, data = client.request_json("POST", "recovery", json_body=body)
    if args.wait and isinstance(data, dict):
        cmd_id = data.get("commandId") or (data.get("receipt") or {}).get("commandId")
        if cmd_id:
            data = {"response": data, "receipt": client.wait_receipt(str(cmd_id), args.wait_timeout)}
    _emit(args, data, _print_action_summary)


def cmd_skip_story(client: FgaaClient, args: argparse.Namespace) -> None:
    _, _, data = client.request_json(
        "POST",
        "actions/skip-story",
        query={"instanceId": client.instance_id},
    )
    _print_json(data)


def _send_fallback_input(client: FgaaClient, args: argparse.Namespace, payload: Dict[str, Any]) -> None:
    control_epoch = args.control_epoch
    scene_epoch = args.scene_epoch
    if control_epoch is None or scene_epoch is None:
        ep = client.fetch_epochs()
        if control_epoch is None:
            control_epoch = ep["controlEpoch"]
        if scene_epoch is None:
            scene_epoch = ep["sceneEpoch"]
    body = dict(payload)
    body["expectedControlEpoch"] = control_epoch
    body["expectedSceneEpoch"] = scene_epoch
    if client.instance_id:
        body["instanceId"] = client.instance_id
    if args.reason:
        body["reason"] = args.reason
    _, _, data = client.request_json("POST", "fallback-input", json_body=body)
    _emit(args, data, _print_action_summary)


def cmd_tap(client: FgaaClient, args: argparse.Namespace) -> None:
    _send_fallback_input(client, args, {"kind": "tap", "x": args.x, "y": args.y})


def cmd_swipe(client: FgaaClient, args: argparse.Namespace) -> None:
    _send_fallback_input(
        client,
        args,
        {
            "kind": "swipe",
            "x1": args.x1,
            "y1": args.y1,
            "x2": args.x2,
            "y2": args.y2,
            "durationMs": args.duration,
        },
    )


def cmd_back(client: FgaaClient, args: argparse.Namespace) -> None:
    _send_fallback_input(client, args, {"kind": "back"})


def _build_validate_payload(
    client: FgaaClient,
    raw_inline: Optional[str],
    file_path: Optional[str],
    apply_timing: str,
    control_epoch: Optional[int],
    config_rev: Optional[int],
) -> Dict[str, Any]:
    _, parsed = _load_json_input(raw_inline, file_path, "--patch")
    if not isinstance(parsed, dict):
        raise CliError("Patch JSON must be an object.")
    # Allow user to pass either a full validate request or just the inner battleConfigPatch dict.
    if "battleConfigPatch" in parsed:
        payload = dict(parsed)
    else:
        payload = {"battleConfigPatch": parsed, "applyTiming": apply_timing}
    if "applyTiming" not in payload:
        payload["applyTiming"] = apply_timing
    if "expectedControlEpoch" not in payload or "expectedRunConfigRevision" not in payload:
        if control_epoch is None or config_rev is None:
            ep = client.fetch_epochs()
            if control_epoch is None:
                control_epoch = ep["controlEpoch"]
            if config_rev is None:
                config_rev = ep["runConfigRevision"]
        payload.setdefault("expectedControlEpoch", control_epoch)
        payload.setdefault("expectedRunConfigRevision", config_rev)
    return payload


def cmd_patch_validate(client: FgaaClient, args: argparse.Namespace) -> None:
    payload = _build_validate_payload(
        client,
        args.patch,
        args.file,
        args.timing,
        args.control_epoch,
        args.config_rev,
    )
    _, _, data = client.request_json(
        "POST",
        "battle-config/validate",
        query={"instanceId": client.instance_id},
        json_body=payload,
    )
    _print_json(data)


def cmd_patch_stage(client: FgaaClient, args: argparse.Namespace) -> None:
    validation_id = args.validation_id
    val_record: Optional[Any] = None
    if not validation_id:
        payload = _build_validate_payload(
            client,
            args.patch,
            args.file,
            "next_run",
            args.control_epoch,
            args.config_rev,
        )
        _, _, val_record = client.request_json(
            "POST",
            "battle-config/validate",
            query={"instanceId": client.instance_id},
            json_body=payload,
        )
        if not isinstance(val_record, dict) or not val_record.get("validationId"):
            raise CliError("Validation did not return a validationId.", exit_code=2, payload=val_record)
        validation_id = str(val_record["validationId"])

    stage_body: Dict[str, Any] = {"validationId": validation_id}
    if client.instance_id:
        stage_body["instanceId"] = client.instance_id
    if args.idempotency_key:
        stage_body["idempotencyKey"] = args.idempotency_key
    _, _, staged = client.request_json("POST", "battle-config/stage", json_body=stage_body)
    out = {"validation": val_record, "staged": staged} if val_record is not None else staged
    _print_json(out)


def cmd_patch_withdraw(client: FgaaClient, args: argparse.Namespace) -> None:
    body: Dict[str, Any] = {"patchId": args.patch_id}
    if client.instance_id:
        body["instanceId"] = client.instance_id
    _, _, data = client.request_json("POST", "battle-config/stage/withdraw", json_body=body)
    _print_json(data)


def cmd_patch_draft(client: FgaaClient, args: argparse.Namespace) -> None:
    validation_id = args.validation_id
    val_record: Optional[Any] = None
    if not validation_id:
        payload = _build_validate_payload(
            client,
            args.patch,
            args.file,
            "next_run",
            args.control_epoch,
            args.config_rev,
        )
        _, _, val_record = client.request_json(
            "POST",
            "battle-config/validate",
            query={"instanceId": client.instance_id},
            json_body=payload,
        )
        if not isinstance(val_record, dict) or not val_record.get("validationId"):
            raise CliError("Validation did not return a validationId.", exit_code=2, payload=val_record)
        validation_id = str(val_record["validationId"])

    body: Dict[str, Any] = {"validationId": validation_id}
    if args.title:
        body["title"] = args.title
    if args.notes:
        body["notes"] = args.notes
    if args.base_preset_id:
        body["basePresetId"] = args.base_preset_id
    _, _, draft = client.request_json("POST", "drafts", json_body=body)
    out = {"validation": val_record, "draft": draft} if val_record is not None else draft
    _print_json(out)


def cmd_simulate(client: FgaaClient, args: argparse.Namespace) -> None:
    _, payload = _load_json_input(args.body, args.file, "--body")
    _, _, data = client.request_json("POST", "simulate", json_body=payload)
    _print_json(data)


def cmd_api(client: FgaaClient, args: argparse.Namespace) -> None:
    query: Dict[str, str] = {}
    for item in args.query or []:
        if "=" not in item:
            raise CliError(f"Invalid --query '{item}', expected KEY=VALUE")
        k, v = item.split("=", 1)
        query[k] = v
    json_body = None
    if args.body is not None or args.file is not None:
        _, json_body = _load_json_input(args.body, args.file, "--body")

    status, headers, raw = client.request(
        args.method,
        args.path,
        query=query or None,
        json_body=json_body,
    )
    if args.output:
        out_path = Path(args.output)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_bytes(raw)
        if args.json:
            _print_json({"status": status, "savedTo": str(out_path), "bytes": len(raw)})
        else:
            print(f"HTTP {status} -> saved {len(raw)} bytes to {out_path}")
        return

    ctype = headers.get("content-type", "")
    if "json" in ctype:
        try:
            _print_json(json.loads(raw.decode("utf-8", errors="replace")))
            return
        except Exception:
            pass
    sys.stdout.write(raw.decode("utf-8", errors="replace"))
    if raw and not raw.endswith(b"\n"):
        sys.stdout.write("\n")


# ============================================================================
# Argument Parser
# ============================================================================


def _add_global_flags(p: argparse.ArgumentParser, *, suppress_defaults: bool = False) -> None:
    d = argparse.SUPPRESS if suppress_defaults else None
    p.add_argument(
        "--url",
        default=d,
        help="FGAA Agent Console base URL, /agent/connect?token=..., or /agent/s/<token> URL (env: FGAA_URL)",
    )
    p.add_argument(
        "--token",
        default=d,
        help="Bearer token (env: FGAA_TOKEN; optional when same-LAN IP+Wi-Fi is already bound)",
    )
    p.add_argument("--instance", default=d, help="Target instanceId (env: FGAA_INSTANCE)")
    p.add_argument(
        "--timeout",
        type=float,
        default=d,
        help="HTTP request timeout in seconds (default: 30)",
    )
    p.add_argument(
        "--json",
        action="store_true",
        default=argparse.SUPPRESS if suppress_defaults else False,
        help="Output machine-readable JSON",
    )
    p.add_argument(
        "--use-proxy",
        action="store_true",
        default=argparse.SUPPRESS if suppress_defaults else False,
        help="Honor system/env HTTP proxy (bypassed by default for direct LAN access)",
    )


def _add_wait_flags(p: argparse.ArgumentParser) -> None:
    p.add_argument("--wait", action="store_true", help="Poll /receipts/<commandId> until engine acknowledgement")
    p.add_argument("--wait-timeout", type=float, default=15.0, help="Seconds to wait for receipt (default: 15)")


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    _add_global_flags(common, suppress_defaults=True)

    parser = argparse.ArgumentParser(
        prog="fgaa-cli.py",
        description=(
            "FGAA Remote Console CLI (zero external dependencies). "
            f"Default server: {_default_base_url()}"
        ),
    )
    _add_global_flags(parser, suppress_defaults=False)
    parser.add_argument("--version", action="version", version=f"fgaa-cli {CLI_VERSION}")

    sub = parser.add_subparsers(dest="command", required=True)

    # Connection & self-discovery
    p_conn = sub.add_parser("connect", parents=[common], help="Bind same-LAN IP+Wi-Fi session via /agent/connect")
    p_conn.add_argument("target", nargs="?", help="Optional /agent/connect?token=... or base URL")
    p_conn.add_argument("--save-token", action="store_true", help="Also persist Bearer token into ~/.config/fgaa-cli/config.json")
    p_conn.set_defaults(func=cmd_connect)

    p_man = sub.add_parser("manual", parents=[common], help="Fetch permission-trimmed Markdown API manual")
    p_man.add_argument("--lang", help="Locale tag (zh-CN, zh-TW, en-US, ja-JP, ko-KR)")
    p_man.set_defaults(func=cmd_manual)

    p_oapi = sub.add_parser("openapi", parents=[common], help="Fetch permission-trimmed OpenAPI 3.1 schema")
    p_oapi.add_argument("--lang", help="Locale tag (zh-CN, zh-TW, en-US, ja-JP, ko-KR)")
    p_oapi.set_defaults(func=cmd_openapi)

    # Read / Observe
    p_st = sub.add_parser("status", parents=[common], help="Show authoritative run status snapshot")
    p_st.set_defaults(func=cmd_status)

    p_scr = sub.add_parser("screen", parents=[common], help="Detect current game screen & quest entries")
    p_scr.set_defaults(func=cmd_screen)

    p_pre = sub.add_parser("presets", parents=[common], help="List local battle presets & launcher options")
    p_pre.set_defaults(func=cmd_presets)

    p_pre1 = sub.add_parser("preset", parents=[common], help="Show full sanitized battleConfig detail for one preset")
    p_pre1.add_argument("preset_id", help="Preset ID from `presets`")
    p_pre1.set_defaults(func=cmd_preset)

    p_popt = sub.add_parser("preset-options", parents=[common], help="Update 10-field launcher options for a preset")
    p_popt.add_argument("preset_id", help="Preset ID")
    p_popt.add_argument("--refill-resource", choices=["none", "Copper", "Bronze", "Silver", "Gold", "SQ"])
    p_popt.add_argument("--refill-count", type=int)
    p_popt.add_argument("--wait-ap", dest="wait_ap", action="store_true", default=None)
    p_popt.add_argument("--no-wait-ap", dest="wait_ap", action="store_false")
    p_popt.add_argument("--limit-runs", type=int)
    p_popt.add_argument("--no-limit-runs", action="store_true")
    p_popt.add_argument("--limit-mats", type=int)
    p_popt.add_argument("--no-limit-mats", action="store_true")
    p_popt.add_argument("--limit-ces", type=int)
    p_popt.add_argument("--no-limit-ces", action="store_true")
    p_popt.add_argument("--navigate-quest", dest="navigate_quest", action="store_true", default=None)
    p_popt.add_argument("--no-navigate-quest", dest="navigate_quest", action="store_false")
    p_popt.set_defaults(func=cmd_preset_options)

    p_tr = sub.add_parser("traces", parents=[common], help="Show recent 10 battle records or one trace by --run-id")
    p_tr.add_argument("--limit", type=int, default=10)
    p_tr.add_argument("--run-id", help="Fetch single trace detail")
    p_tr.set_defaults(func=cmd_traces)

    p_ts = sub.add_parser("trace-snapshot", parents=[common], help="Download PNG snapshot for a battle trace")
    p_ts.add_argument("run_id")
    p_ts.add_argument("snapshot_id")
    p_ts.add_argument("-o", "--output", required=True, help="Output PNG file path")
    p_ts.set_defaults(func=cmd_trace_snapshot)

    p_shot = sub.add_parser("screenshot", parents=[common], help="Capture live sanitized PNG screenshot")
    p_shot.add_argument("-o", "--output", default="fgaa-screenshot.png", help="Output PNG path (default: fgaa-screenshot.png)")
    p_shot.add_argument("--fresh", dest="fresh", action="store_true", default=None, help="Force fresh capture")
    p_shot.add_argument("--cached", dest="fresh", action="store_false", help="Allow cached frame if fresh enough")
    p_shot.set_defaults(func=cmd_screenshot)

    p_led = sub.add_parser("ledger", parents=[common], help="Show persistent campaign farming ledger")
    p_led.add_argument("--campaign", help="Optional campaignId filter")
    p_led.set_defaults(func=cmd_ledger)

    p_inc = sub.add_parser("incidents", parents=[common], help="Query sanitized cross-run incidents")
    p_inc.add_argument("--profile")
    p_inc.add_argument("--region")
    p_inc.add_argument("--offset", type=int, default=0)
    p_inc.add_argument("--limit", type=int, default=20)
    p_inc.set_defaults(func=cmd_incidents)

    p_diag = sub.add_parser("diag", parents=[common], help="Fetch on-demand runtime diagnostics (1 req / 5s)")
    p_diag.set_defaults(func=cmd_diag)

    p_set = sub.add_parser("settings", parents=[common], help="Show whitelisted read-only global settings")
    p_set.add_argument("--server", help="Optional server region (Cn, Jp, En, Tw, Kr)")
    p_set.set_defaults(func=cmd_settings)

    p_mech = sub.add_parser("mechanics", parents=[common], help="Lookup offline quest mechanics")
    p_mech.add_argument("quest_id")
    p_mech.add_argument("--region", default="CN")
    p_mech.add_argument("--phase", type=int)
    p_mech.add_argument("--enemy-hash")
    p_mech.add_argument("--force-refresh", action="store_true")
    p_mech.set_defaults(func=cmd_mechanics)

    p_sr = sub.add_parser("stress-reports", parents=[common], help="List cached offline battle stress reports")
    p_sr.add_argument("--plan-id")
    p_sr.set_defaults(func=cmd_stress_reports)

    p_rec = sub.add_parser("receipt", parents=[common], help="Query command acknowledgement receipt")
    p_rec.add_argument("command_id")
    p_rec.set_defaults(func=cmd_receipt)

    p_watch = sub.add_parser("watch", parents=[common], help="Long-poll real-time events (/events/poll)")
    p_watch.add_argument("--after", type=int, default=0, help="Start cursor afterSequence (default: 0)")
    p_watch.add_argument("--poll-timeout", type=int, default=25, help="Per-request long-poll seconds (0..30)")
    p_watch.add_argument("--types", help="Comma-separated event types filter (e.g. modalBlocked,watchdogStall,finished)")
    p_watch.add_argument("--once", action="store_true", help="Exit after a single poll response")
    p_watch.set_defaults(func=cmd_watch)

    # Game / Display / Batch Control
    p_lg = sub.add_parser("launch", parents=[common], help="Auto-launch FGO and connect automation controller")
    p_lg.add_argument("--mode", choices=["auto", "virtual", "overlay"], default="auto")
    p_lg.add_argument("--backend", choices=["auto", "virtual_shizuku", "local_shizuku", "local_accessibility"])
    p_lg.add_argument("--server", help="Target server (Cn, Jp, En, Tw, Kr)")
    p_lg.add_argument("--package", help="Explicit FGO package name (15-package whitelist)")
    p_lg.add_argument("--force-recreate", action="store_true", help="Tear down & recreate Android virtual display")
    p_lg.add_argument("--auto-enter-terminal", action="store_true", help="Wait & safely enter Terminal/QuestSelect")
    p_lg.add_argument("--max-wait", type=int, help="Seconds bound for --auto-enter-terminal (1..180)")
    p_lg.set_defaults(func=cmd_launch)

    p_rd = sub.add_parser("release-display", parents=[common], help="Release active Android virtual display")
    p_rd.set_defaults(func=cmd_release_display)

    p_ss = sub.add_parser("screensaver", parents=[common], help="Toggle Android virtual-display black screensaver")
    p_ss.add_argument("state", choices=["on", "off"])
    p_ss.set_defaults(func=cmd_screensaver)

    p_start = sub.add_parser("start", parents=[common], help="Start a declarative farming batch")
    p_start.add_argument("preset_id", help="Local battle-library.json preset ID")
    p_start.add_argument("--campaign", help="Optional campaignId for ledger grouping")
    p_start.add_argument("--profile", help="Optional profileId")
    p_start.add_argument("--region", help="Optional server/region (CN, JP, NA, TW, KR)")
    p_start.add_argument("--refill", choices=["none", "Copper", "Bronze", "Silver", "Gold", "SQ"])
    p_start.add_argument("--refill-count", type=int)
    p_start.add_argument("--runs", type=int, help="Limit total runs (1..999)")
    p_start.add_argument("--mats", type=int, help="Limit material drops (1..999)")
    p_start.add_argument("--ces", type=int, help="Limit CE drops (1..999)")
    p_start.add_argument("--wait-ap", dest="wait_ap", action="store_true", default=None)
    p_start.add_argument("--no-wait-ap", dest="wait_ap", action="store_false")
    p_start.add_argument("--navigate-quest", dest="navigate_quest", action="store_true", default=None)
    p_start.add_argument("--no-navigate-quest", dest="navigate_quest", action="store_false")
    p_start.add_argument("--auto-launch", action="store_true", help="Auto-launch FGO before starting")
    p_start.add_argument("--launch-mode", choices=["auto", "virtual", "overlay"])
    p_start.add_argument("--launch-package")
    p_start.add_argument("--override-validation-id", help="Ephemeral validated patch ID for this batch only")
    p_start.add_argument("--deadline", help="RFC3339 UTC stop deadline")
    p_start.add_argument("--raid-hp", type=int, help="Stop when raid remaining HP <= threshold")
    p_start.set_defaults(func=cmd_start)

    p_adj = sub.add_parser("adjust", parents=[common], help="Adjust active batch limitRuns / refillCount online")
    p_adj.add_argument("--runs", type=int, help="New limitRuns")
    p_adj.add_argument("--refill-count", type=int, help="New refillCount")
    p_adj.add_argument("--reason")
    p_adj.add_argument("--control-epoch", type=int, help="Explicit expectedControlEpoch (auto-fetched if omitted)")
    p_adj.set_defaults(func=cmd_adjust)

    # Run Control Actions
    for cmd_name, slug, help_text in [
        ("pause", "pause", "Pause the active run"),
        ("resume", "resume", "Resume a pause created by this session"),
        ("finish", "finish-current-battle", "Stop cleanly after the current battle finishes"),
        ("stop-queue", "stop-queue-after-battle", "Clear remaining queue cleanly after current battle"),
        ("cancel", "cancel-run", "Cancel the active run (operator)"),
    ]:
        p_act = sub.add_parser(cmd_name, parents=[common], help=help_text)
        p_act.add_argument("--control-epoch", type=int, help="Explicit expectedControlEpoch (auto-fetched if omitted)")
        p_act.add_argument("--idempotency-key", help="Optional idempotency key")
        _add_wait_flags(p_act)
        p_act.set_defaults(func=lambda c, a, s=slug: _run_control_action(c, a, s))

    # Recovery, Story Skip & Fallback Input
    p_rcv = sub.add_parser("recovery", parents=[common], help="Dispatch sceneEpoch-bound enum recovery")
    p_rcv.add_argument("action", choices=["dismiss_modal", "retry_support", "withdraw_battle", "continue_without_click"])
    p_rcv.add_argument("--button-index", type=int, help="Button index for dismiss_modal")
    p_rcv.add_argument("--control-epoch", type=int, help="Explicit expectedControlEpoch (auto-fetched if omitted)")
    p_rcv.add_argument("--scene-epoch", type=int, help="Explicit expectedSceneEpoch (auto-fetched if omitted)")
    _add_wait_flags(p_rcv)
    p_rcv.set_defaults(func=cmd_recovery)

    p_skip = sub.add_parser("skip-story", parents=[common], help="Controlled 2-step story skip (idle/modal/paused only)")
    p_skip.set_defaults(func=cmd_skip_story)

    p_tap = sub.add_parser("tap", parents=[common], help="Guarded fallback tap at normalized 0..1 coordinates")
    p_tap.add_argument("x", type=float, help="Normalized X (0.0..1.0)")
    p_tap.add_argument("y", type=float, help="Normalized Y (0.0..1.0)")
    p_tap.add_argument("--reason")
    p_tap.add_argument("--control-epoch", type=int)
    p_tap.add_argument("--scene-epoch", type=int)
    p_tap.set_defaults(func=cmd_tap)

    p_swp = sub.add_parser("swipe", parents=[common], help="Guarded fallback swipe at normalized 0..1 coordinates")
    p_swp.add_argument("x1", type=float)
    p_swp.add_argument("y1", type=float)
    p_swp.add_argument("x2", type=float)
    p_swp.add_argument("y2", type=float)
    p_swp.add_argument("--duration", type=int, default=300, help="Duration in ms (50..3000, default: 300)")
    p_swp.add_argument("--reason")
    p_swp.add_argument("--control-epoch", type=int)
    p_swp.add_argument("--scene-epoch", type=int)
    p_swp.set_defaults(func=cmd_swipe)

    p_bk = sub.add_parser("back", parents=[common], help="Guarded fallback Android back key")
    p_bk.add_argument("--reason")
    p_bk.add_argument("--control-epoch", type=int)
    p_bk.add_argument("--scene-epoch", type=int)
    p_bk.set_defaults(func=cmd_back)

    # Battle Config Patch & Simulation
    p_patch = sub.add_parser("patch", parents=[common], help="Validate, stage, withdraw, or draft battle config patches")
    patch_sub = p_patch.add_subparsers(dest="patch_command", required=True)

    p_pv = patch_sub.add_parser("validate", parents=[common], help="Dry-run validate a battle config patch")
    p_pv.add_argument("--patch", help="Inline JSON patch object (inner patch or full validate body)")
    p_pv.add_argument("--file", help="Read JSON patch from file (or '-' for stdin)")
    p_pv.add_argument("--timing", default="next_run")
    p_pv.add_argument("--control-epoch", type=int)
    p_pv.add_argument("--config-rev", type=int)
    p_pv.set_defaults(func=cmd_patch_validate)

    p_ps = patch_sub.add_parser("stage", parents=[common], help="Stage a validated patch (or validate+stage in one step)")
    p_ps.add_argument("--validation-id", help="Existing validationId from `patch validate`")
    p_ps.add_argument("--patch", help="Inline JSON patch to auto-validate and stage")
    p_ps.add_argument("--file", help="Read JSON patch from file (or '-' for stdin)")
    p_ps.add_argument("--control-epoch", type=int)
    p_ps.add_argument("--config-rev", type=int)
    p_ps.add_argument("--idempotency-key")
    p_ps.set_defaults(func=cmd_patch_stage)

    p_pw = patch_sub.add_parser("withdraw", parents=[common], help="Withdraw own pending staged patch")
    p_pw.add_argument("patch_id")
    p_pw.set_defaults(func=cmd_patch_withdraw)

    p_pd = patch_sub.add_parser("draft", parents=[common], help="Save validated patch to isolated agent-drafts/")
    p_pd.add_argument("--validation-id", help="Existing validationId from `patch validate`")
    p_pd.add_argument("--patch", help="Inline JSON patch to auto-validate and save as draft")
    p_pd.add_argument("--file", help="Read JSON patch from file (or '-' for stdin)")
    p_pd.add_argument("--title")
    p_pd.add_argument("--notes")
    p_pd.add_argument("--base-preset-id")
    p_pd.add_argument("--control-epoch", type=int)
    p_pd.add_argument("--config-rev", type=int)
    p_pd.set_defaults(func=cmd_patch_draft)

    p_sim = sub.add_parser("simulate", parents=[common], help="Run offline headless Laplace simulation")
    p_sim.add_argument("--body", help="Inline simulation JSON payload")
    p_sim.add_argument("--file", help="Read simulation JSON payload from file (or '-' for stdin)")
    p_sim.set_defaults(func=cmd_simulate)

    # Generic Escape Hatch
    p_api = sub.add_parser("api", parents=[common], help="Call any Agent Console endpoint directly")
    p_api.add_argument("method", help="HTTP method (GET, POST, PUT, DELETE)")
    p_api.add_argument("path", help="Relative API path (e.g. status, presets) or /agent/...")
    p_api.add_argument("--body", help="Inline JSON body")
    p_api.add_argument("--file", help="Read JSON body from file (or '-' for stdin)")
    p_api.add_argument("--query", action="append", help="Query param KEY=VALUE (repeatable)")
    p_api.add_argument("-o", "--output", help="Write raw response bytes to file")
    p_api.set_defaults(func=cmd_api)

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    _configure_stdio()
    parser = build_parser()
    args = parser.parse_args(argv)

    cfg = _load_config()
    raw_url = args.url or os.environ.get("FGAA_URL") or cfg.get("baseUrl") or _default_base_url()
    raw_token = args.token or os.environ.get("FGAA_TOKEN") or cfg.get("token")
    instance_id = args.instance or os.environ.get("FGAA_INSTANCE") or cfg.get("instanceId")
    timeout = args.timeout if args.timeout is not None else 30.0

    try:
        client = FgaaClient(
            raw_url,
            token=raw_token,
            instance_id=instance_id,
            timeout=timeout,
            use_proxy=bool(getattr(args, "use_proxy", False)),
        )
        args.func(client, args)
        return 0
    except CliError as err:
        if getattr(args, "json", False):
            err_obj: Dict[str, Any] = {"ok": False, "error": str(err)}
            if err.status_code is not None:
                err_obj["status"] = err.status_code
            if err.payload is not None:
                err_obj["detail"] = err.payload
            print(json.dumps(err_obj, ensure_ascii=False, indent=2), file=sys.stderr)
        else:
            print(f"Error: {err}", file=sys.stderr)
            if isinstance(err.payload, dict) and err.payload.get("errors"):
                print(json.dumps(err.payload["errors"], ensure_ascii=False, indent=2), file=sys.stderr)
        return err.exit_code
    except ValueError as err:
        print(f"Error: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
