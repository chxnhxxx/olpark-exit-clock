"""Record the park's live parking total once a minute on show days (Seoul time).
At all other hours only the live feed (live.json on the `live` branch) is kept fresh, so a new screen can decide at once.

Run by .github/workflows/record.yml every 30 minutes between 13:00 and 00:30 KST.
Each run samples for up to RUN_MINUTES, then merges into records/YYYY-MM-DD.json
(deduplicated by minute), so overlapping or delayed runs never lose data.
"""
import datetime as dt
import json
import os
import pathlib
import subprocess
import sys
import time
import urllib.request

API = "https://www.ksponco.or.kr/online/main/parkingorsApi.do?apiKey=PARKING21803504"
RUN_MINUTES = int(os.environ.get("RUN_MINUTES", "40"))
KST = dt.timezone(dt.timedelta(hours=9))
END_OF_DAY = 24 * 60 + 30  # stop recording 00:30 the next morning


def now_kst():
    return dt.datetime.now(KST)


def record_day(t):
    # Runs delayed into the morning still belong to the previous show night.
    return (t - dt.timedelta(days=1)).date() if t.hour < 13 else t.date()


def minute_of(t, day):
    return int((t - dt.datetime.combine(day, dt.time(), KST)).total_seconds() // 60)


def shows_on(day):
    snap = json.loads(pathlib.Path("schedule.json").read_text(encoding="utf-8-sig"))
    iso, items, seen = day.isoformat(), [], set()
    for month in snap["months"].values():
        for group in month:
            for ev in group if isinstance(group, list) else [group]:
                if (ev.get("beginDt", "") <= iso <= ev.get("endDt", "") and ev.get("delYn") != "Y"
                        and str(ev.get("plc") or "").strip()):
                    key = ev.get("evtSeq") or (ev.get("title"), ev.get("plc"))
                    if key in seen:
                        continue
                    seen.add(key)
                    items.append({k: ev.get(k) for k in ("evtSeq", "title", "plc", "beginDt", "endDt", "tm", "ndTm", "ndTmSource")})
    return items


def playing_on(day):
    """Shows whose run covers `day` AND that actually play that day. A long run (e.g. 11/28~1/3) has dark days
    (Mondays); the app reads the weekday times in `tm`, so ask the same engine. Unknown (no `tm`, or the engine
    fails) keeps the show, so a real night is never skipped."""
    shows = shows_on(day)
    if not shows or not all(str(s.get("tm") or "").strip() for s in shows):
        return shows
    try:
        out = subprocess.run(["node", "scripts/night_log.cjs", "forecast"], capture_output=True, text=True, timeout=30,
                             input=json.dumps({"day": day.isoformat(), "shows": shows}, ensure_ascii=False), encoding="utf-8")
        if json.loads(out.stdout) == []:
            return []
    except Exception:
        pass
    return shows


def fetch():
    req = urllib.request.Request(API, headers={"User-Agent": "olpark-exit-clock recorder"})
    with urllib.request.urlopen(req, timeout=20) as r:
        value = json.loads(r.read())[0]["parking_sum"]
    if isinstance(value, bool) or not str(value).strip().isdigit():
        raise ValueError("invalid parking count")
    return int(value)


LIVE_URL = "https://api.github.com/repos/{repo}/contents/live.json"
_live_sha = {}


def push_live(tail, anchors=()):
    """Publish the last 30 one-minute samples to the `live` branch so a freshly opened app can start at once.
    Only inside GitHub Actions with a token; any failure is ignored (the minute record is unaffected)."""
    token, repo = os.environ.get("GH_TOKEN"), os.environ.get("GITHUB_REPOSITORY")
    if os.environ.get("GITHUB_ACTIONS") != "true" or not token or not repo:
        return
    import base64
    url = LIVE_URL.format(repo=repo)
    head = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
            "User-Agent": "olpark-exit-clock recorder"}
    try:
        if "sha" not in _live_sha:
            try:
                with urllib.request.urlopen(urllib.request.Request(url + "?ref=live", headers=head), timeout=15) as r:
                    _live_sha["sha"] = json.loads(r.read())["sha"]
            except Exception:
                _live_sha["sha"] = None
        body = json.dumps({"updated": int(time.time() * 1000), "samples": tail[-30:], "anchors": list(anchors)}, separators=(",", ":"))
        data = {"message": "실시간 미리 채움", "branch": "live",
                "content": base64.b64encode(body.encode()).decode()}
        if _live_sha.get("sha"):
            data["sha"] = _live_sha["sha"]
        req = urllib.request.Request(url, data=json.dumps(data).encode(), method="PUT",
                                     headers={**head, "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=15) as r:
            _live_sha["sha"] = json.loads(r.read())["content"]["sha"]
    except Exception as e:
        _live_sha.pop("sha", None)
        print(f"미리 채움 저장 실패 {type(e).__name__}")


def _gh(path, data=None, method=None):
    token, repo = os.environ.get("GH_TOKEN"), os.environ.get("GITHUB_REPOSITORY")
    head = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
            "User-Agent": "olpark-exit-clock recorder", "Content-Type": "application/json"}
    req = urllib.request.Request(f"https://api.github.com/repos/{repo}/{path}", method=method,
                                 data=None if data is None else json.dumps(data).encode(), headers=head)
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.loads(r.read())


def live_tail():
    """The samples already published in live.json (last 30 min): a new run continues them instead of starting the
    feed from one sample, so a screen opened right after a hand-over between runs still gets a 5-minute change."""
    if os.environ.get("GITHUB_ACTIONS") != "true" or not os.environ.get("GH_TOKEN"):
        return []
    try:
        import base64
        doc = json.loads(base64.b64decode(_gh("contents/live.json?ref=live")["content"]))
        now = time.time() * 1000
        return [s for s in doc.get("samples", []) if isinstance(s, list) and len(s) == 2 and 0 <= now - s[0] < 30 * 60000]
    except Exception:
        return []


def reset_live_branch():
    """Once a day: replace the `live` branch with a single commit holding the current live.json. The feed commits
    every 2 minutes all day, and nobody needs that history; this keeps the repository small until 2028."""
    if os.environ.get("GITHUB_ACTIONS") != "true" or not os.environ.get("GH_TOKEN"):
        return
    try:
        import base64
        cur = _gh("contents/live.json?ref=live")
        tree = _gh("git/trees", {"tree": [{"path": "live.json", "mode": "100644", "type": "blob",
                                           "content": base64.b64decode(cur["content"]).decode()}]}, "POST")
        commit = _gh("git/commits", {"message": "실시간 미리 채움 (하루 한 번 이력 정리)", "tree": tree["sha"], "parents": []}, "POST")
        _gh("git/refs/heads/live", {"sha": commit["sha"], "force": True}, "PATCH")
        _live_sha["sha"] = tree["tree"][0]["sha"]
        print("live 브랜치 이력 정리")
    except Exception as e:
        print(f"live 브랜치 정리 실패 {type(e).__name__}")


def morning_floor(day, old=None):
    path = pathlib.Path("records/floor.json")
    if path.exists():
        floor = json.loads(path.read_text(encoding="utf-8"))
        for h in floor.get("history", []):
            if h.get("day") == day.isoformat():
                return h["count"]
    return (old or {}).get("floor")


def night_log(day, shows, samples):
    """Ask engine.js what the app shows now (first range, confirmed time, cleared time)."""
    try:
        doc = {"day": day.isoformat(), "shows": shows, "samples": sorted([m, v] for m, v in samples.items())}
        if (floor := morning_floor(day)) is not None:
            doc["floor"] = floor
        out = subprocess.run(["node", "scripts/night_log.cjs"], input=json.dumps(doc, ensure_ascii=False),
                             capture_output=True, text=True, timeout=30, encoding="utf-8")
        return json.loads(out.stdout) if out.returncode == 0 and out.stdout.strip() else {}
    except Exception as e:  # never let logging stop the recording
        print(f"판단 기록 실패 {type(e).__name__}")
        return {}


def log_decisions(log, now, verdict):
    """Keep each decision the first time it appears, stamped with the wall-clock time it was made.
    Returns True when a new pre-surge range was added, so the caller can put it on record right away."""
    stamp = f"{now:%Y-%m-%d %H:%M}"  # full date: a run after midnight must not look earlier than 20:32
    for key in ("onset", "firstRange", "confirmed", "cleared"):
        if key in verdict and key not in log:
            log[key] = {"value": verdict[key], "loggedAt": stamp}
            print(f"{now:%H:%M} 판단 기록 {key}: {verdict[key]}")
    added = False
    for item in verdict.get("preRanges", []):
        key = f"preRange {item['end']}"
        if key not in log:
            log[key] = {"value": item, "loggedAt": stamp}
            print(f"{now:%H:%M} 종료 전 예보 {item['end']} 종료: {item['range']}")
            added = True
    return added


def save_forecast(day, shows):
    """Before the night: save the schedule-based forecast once, pushed right away so its time is on record."""
    if os.environ.get("GITHUB_ACTIONS") != "true":
        return  # only the scheduled job writes to the repository
    path = pathlib.Path(f"records/{day.isoformat()}.json")
    for attempt in range(6):
        subprocess.run(["git", "fetch", "-q", "origin", "main"], check=True)
        subprocess.run(["git", "reset", "-q", "--hard", "origin/main"], check=True)
        old = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        if "forecast" in old:
            return
        try:
            out = subprocess.run(["node", "scripts/night_log.cjs", "forecast"], capture_output=True, text=True, timeout=30,
                                 input=json.dumps({"day": day.isoformat(), "shows": shows}, ensure_ascii=False), encoding="utf-8")
            items = json.loads(out.stdout)
        except Exception as e:
            print(f"예보 저장 실패 {type(e).__name__}")
            return
        doc = {"day": day.isoformat(),
               "source": "한국체육산업개발 실시간 주차현황 API(parkingorsApi.do), 세 주차장 합계, GitHub Actions에서 1분 간격 수집",
               "unit": "samples = [그날 0시부터 지난 분, 주차 중 대수]", "shows": shows, "samples": [], **old,
               "forecast": {"loggedAt": f"{now_kst():%Y-%m-%d %H:%M}", "basis": "공식 일정 종료 + 공연장별 출차 지연, 2025 공연장별 범위",
                            "items": items}}
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        subprocess.run(["git", "add", str(path)], check=True)
        subprocess.run(["git", "commit", "-q", "-m", f"공연 밤 사전 예보 {day.isoformat()}"], check=True)
        if subprocess.run(["git", "push", "-q", "origin", "HEAD:main"]).returncode == 0:
            print("예보 저장: " + " / ".join(f"{i['title'][:12]} {i.get('clearRange', '종료 모름')}" for i in items))
            return
        time.sleep(5 + attempt * 5)


def merge_and_push(day, shows, samples, decisions=None):
    if os.environ.get("GITHUB_ACTIONS") != "true":
        print("GitHub Actions 밖: 저장소에 쓰지 않음")
        return
    path = pathlib.Path(f"records/{day.isoformat()}.json")
    for attempt in range(6):
        subprocess.run(["git", "fetch", "-q", "origin", "main"], check=True)
        subprocess.run(["git", "reset", "-q", "--hard", "origin/main"], check=True)
        old = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        merged = {m: v for m, v in old.get("samples", [])}
        merged.update(samples)
        doc = {
            "day": day.isoformat(),
            "source": "한국체육산업개발 실시간 주차현황 API(parkingorsApi.do), 세 주차장 합계, GitHub Actions에서 1분 간격 수집",
            "unit": "samples = [그날 0시부터 지난 분, 주차 중 대수]",
            "shows": shows or old.get("shows", []),
            **({"floor": f} if (f := morning_floor(day, old)) is not None else {}),
            **({"forecast": old["forecast"]} if "forecast" in old else {}),
            "samples": sorted([m, v] for m, v in merged.items()),
        }
        # decisions made live on this night: keep whichever run logged each one first
        logged = dict(old.get("decisions", {}))
        for key, entry in (decisions or {}).items():
            if key not in logged or entry["loggedAt"] < logged[key]["loggedAt"]:
                logged[key] = entry
        if logged:
            doc["decisions"] = logged
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        index_path = pathlib.Path("records/index.json")
        index = json.loads(index_path.read_text(encoding="utf-8")) if index_path.exists() else {"days": []}
        entry = {"day": day.isoformat(), "count": len(doc["samples"]),
                 "first": doc["samples"][0][0], "last": doc["samples"][-1][0],
                 "titles": [s["title"] for s in doc["shows"]]}
        index["days"] = sorted([d for d in index["days"] if d["day"] != entry["day"]] + [entry], key=lambda d: d["day"], reverse=True)
        index_path.write_text(json.dumps(index, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        subprocess.run(["git", "add", "records"], check=True)
        if subprocess.run(["git", "diff", "--cached", "--quiet"]).returncode == 0:
            return
        subprocess.run(["git", "commit", "-q", "-m", f"공연 밤 주차 실측 기록 {day.isoformat()}"], check=True)
        if subprocess.run(["git", "push", "-q", "origin", "HEAD:main"]).returncode == 0:
            print(f"saved {len(samples)} new samples, {len(doc['samples'])} total")
            return
        time.sleep(5 + attempt * 5)
    sys.exit("push failed")


def save_floor(t):
    """Once each morning: the API count with the lots empty, used by the app as the queue floor."""
    if os.environ.get("GITHUB_ACTIONS") != "true":
        print("GitHub Actions 밖: 저장소에 쓰지 않음")
        return
    count = fetch()
    path = pathlib.Path("records/floor.json")
    for attempt in range(6):
        subprocess.run(["git", "fetch", "-q", "origin", "main"], check=True)
        subprocess.run(["git", "reset", "-q", "--hard", "origin/main"], check=True)
        old = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        history = [h for h in old.get("history", []) if h.get("day") != t.date().isoformat()][-13:]
        entry = {"day": t.date().isoformat(), "at": f"{t:%H:%M}", "count": count}
        doc = {**entry, "note": "05시 무렵 실시간 주차 대수(주차장이 거의 빈 시각). 출차 대기열 계산의 기준값", "history": history + [entry]}
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        subprocess.run(["git", "add", str(path)], check=True)
        if subprocess.run(["git", "diff", "--cached", "--quiet"]).returncode == 0:
            return
        subprocess.run(["git", "commit", "-q", "-m", f"아침 기준 주차 대수 {entry['day']}"], check=True)
        if subprocess.run(["git", "push", "-q", "origin", "HEAD:main"]).returncode == 0:
            print(f"floor {count} saved")
            return
        time.sleep(5 + attempt * 5)
    print("바닥값 저장 실패: push")


def feed_only(until, why):
    """Outside a show night's recording: keep live.json fresh all day (nothing is written to records/), so a screen
    opened at any hour shows the last 5 minutes at once instead of waiting 5 minutes for its own samples.
    Also takes the 05:00 morning floor and tidies the live branch once a day. Returns the time it stopped."""
    print(f"{why}: {until:%m-%d %H:%M}까지 실시간 값만 2분마다 올립니다.")
    tail, errors, floored, pushed = live_tail(), 0, False, False
    t = now_kst()
    while t < until:
        if not floored and 5 <= t.hour < 8:
            floored = True
            try:
                path = pathlib.Path("records/floor.json")
                if not path.exists() or json.loads(path.read_text(encoding="utf-8")).get("day") != t.date().isoformat():
                    save_floor(t)
                    reset_live_branch()
            except Exception as e:
                print(f"바닥값 저장 실패 {type(e).__name__}")
        try:
            tail = [s for s in tail if t.timestamp() * 1000 - s[0] < 30 * 60000]
            tail.append([int(t.timestamp() * 1000), fetch()])
            if t.minute % 2 == 0 or not pushed:  # first sample at once: the hand-over gap stays short
                push_live(tail)
                pushed = True
        except Exception as e:
            errors += 1
            print(f"{t:%H:%M} 실패 {type(e).__name__}")
        time.sleep(max(0, 60 - time.time() % 60 + 1))
        t = now_kst()
    print(f"실시간 값만 올림: 실패 {errors}회")
    return t


def chain_next(minutes=None):
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
            out.write(f"next_minutes={minutes or CHAIN_MAX}\n")


CHAIN_MAX = 330  # one job may run 6 h; leave room for checkout and push
WAIT_MAX = 300  # a morning run waits at most this long for 13:00, then hands over to the next run


def main():
    start = launched = now_kst()  # the 05:00 morning floor is taken inside feed_only, which covers every morning
    day = record_day(start)
    stop = dt.datetime.combine(day + dt.timedelta(days=1), dt.time(0, 31), KST)
    if start >= stop:
        # Morning run (05:00 floor run, or a scheduled run that fired early): on a show day, wait for 13:00 and
        # start the night here, instead of hoping a scheduled run fires in the afternoon (they are often skipped).
        today = start.date()
        open_at = dt.datetime.combine(today, dt.time(13, 0), KST)
        if not playing_on(today) and os.environ.get("FORCE") != "1":
            # No show today: keep the feed fresh until 13:00 (or this job's limit), then hand over.
            feed_only(min(open_at, launched + dt.timedelta(minutes=CHAIN_MAX)), "기록 시간 밖, 오늘은 공연 없음")
            return chain_next()
        wait = (open_at - now_kst()).total_seconds()
        if wait > WAIT_MAX * 60:
            print(f"13:00까지 {int(wait // 60)}분: {WAIT_MAX}분 뒤 다음 실행으로 넘깁니다.")
            feed_only(now_kst() + dt.timedelta(minutes=WAIT_MAX), "13:00 기록 전")
            return chain_next()
        print(f"13:00까지 {max(0, int(wait // 60))}분 기다렸다가 기록을 시작합니다.")
        feed_only(open_at + dt.timedelta(seconds=5), "13:00 기록 전")
        start = now_kst()
        day = record_day(start)
        stop = dt.datetime.combine(day + dt.timedelta(days=1), dt.time(0, 31), KST)
    shows = playing_on(day)
    if not shows and os.environ.get("FORCE") != "1":
        print(f"{day}: 올림픽공원 등록 공연 없음, 기록 안 함")
        feed_only(min(stop, launched + dt.timedelta(minutes=CHAIN_MAX)), "공연 없는 날")
        return chain_next()
    print(f"{day}: " + " / ".join(s["title"] for s in shows))
    save_forecast(day, shows)
    samples, errors = {}, 0
    old_path = pathlib.Path(f"records/{day.isoformat()}.json")
    known = {m: v for m, v in json.loads(old_path.read_text(encoding="utf-8")).get("samples", [])} if old_path.exists() else {}
    decisions = {}
    tail = live_tail()
    deadline = min(start + dt.timedelta(minutes=RUN_MINUTES), launched + dt.timedelta(minutes=CHAIN_MAX), stop)
    while True:
        t = now_kst()
        m = minute_of(t, day)
        if t >= deadline or m > END_OF_DAY:
            break
        try:
            samples[m] = fetch()
            tail.append([int(t.timestamp() * 1000), samples[m]])
            tail = [s for s in tail if tail[-1][0] - s[0] < 30 * 60000]
            if m % 2 == 0 or len(samples) == 1:
                # 5-minute values of the whole night so far: a screen opened after a show's end can still find
                # the count 30 min before that end (the range shown before the surge)
                midnight = dt.datetime.combine(day, dt.time(), KST).timestamp() * 1000
                anchors = [[int(midnight + k * 60000), v] for k, v in sorted({**known, **samples}.items()) if k % 5 == 0]
                push_live(tail, anchors)
            if log_decisions(decisions, t, night_log(day, shows, {**known, **samples})) and os.environ.get("GITHUB_ACTIONS") == "true":
                merge_and_push(day, shows, samples, decisions)  # commit the pre-surge forecast before the surge
        except Exception as e:
            errors += 1
            print(f"{t:%H:%M} 실패 {type(e).__name__}")
        time.sleep(60 - time.time() % 60 + 1)
    print(f"수집 {len(samples)}분, 실패 {errors}회")
    if samples:
        merge_and_push(day, shows, samples, decisions)
    # Chain the next run ourselves: GitHub's scheduled runs are often skipped, so a show night must not depend on them.
    # After 00:30 the next run only keeps the live feed fresh until the next night.
    left = int((stop - t).total_seconds() // 60)  # t: last loop clock reading
    chain_next(min(left, CHAIN_MAX) if left > 5 else CHAIN_MAX)
    attempts = len(samples) + errors
    summary = f"주차 기록 {day}: 수집 {len(samples)}분 / 실패 {errors}회"
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as report:
            report.write(summary + "\n")
    if not samples or (attempts and errors / attempts > 0.5):
        raise RuntimeError("주차 수집 실패: 표본이 없거나 실패율이 50%를 초과했습니다.")


if __name__ == "__main__":
    main()
