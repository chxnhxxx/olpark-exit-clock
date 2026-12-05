"""Regressions for recording boundaries, collection failures and secret transport."""
import contextlib
import datetime as dt
import importlib.util
import io
import json
import os
import pathlib
import runpy
import sys
import tempfile
import unittest
import urllib.error
from unittest import mock

# The recorder writes to the real repository only inside GitHub Actions. Tests must never do that, even in CI.
os.environ.pop("GITHUB_ACTIONS", None)
ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
spec = importlib.util.spec_from_file_location("record_night", ROOT / "scripts/record_night.py")
recorder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recorder)


@mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": ""})
class RecordingTests(unittest.TestCase):
    def test_midnight_boundary_and_delayed_runs(self):
        previous = dt.date(2026, 12, 31)
        for hour, minute in ((0, 29), (0, 30), (0, 31), (12, 59)):
            stamp = dt.datetime(2027, 1, 1, hour, minute, tzinfo=recorder.KST)
            self.assertEqual(recorder.record_day(stamp), previous)
        stamp = dt.datetime(2027, 1, 1, 13, tzinfo=recorder.KST)
        self.assertEqual(recorder.record_day(stamp), stamp.date())

    def test_only_0030_sample_is_recorded_at_boundary(self):
        stamp = dt.datetime(2027, 1, 1, 0, 30, tzinfo=recorder.KST)
        with mock.patch.object(recorder, "now_kst", side_effect=[stamp, stamp, stamp + dt.timedelta(minutes=1)]), \
             mock.patch.object(recorder, "shows_on", return_value=[{"title": "밤 공연"}]), \
             mock.patch.object(recorder, "fetch", return_value=1000), \
             mock.patch.object(recorder.time, "sleep"), \
             mock.patch.object(recorder, "merge_and_push") as save:
            recorder.main()
            self.assertEqual(save.call_args.args[0], dt.date(2026, 12, 31))
            self.assertEqual(save.call_args.args[2], {1470: 1000})

    def test_outside_collection_window_does_not_start_a_new_night(self):
        stamp = dt.datetime(2027, 1, 1, 0, 31, tzinfo=recorder.KST)
        with mock.patch.object(recorder, "now_kst", return_value=stamp), \
             mock.patch.object(recorder, "shows_on", return_value=[]), \
             mock.patch.object(recorder, "feed_only") as feed, \
             mock.patch.object(recorder, "merge_and_push") as save:
            recorder.main()
            save.assert_not_called()
            # no show today: only the live feed, until this job's limit (13:00 is later)
            self.assertEqual(feed.call_args.args[0], stamp + dt.timedelta(minutes=recorder.CHAIN_MAX))

    def test_no_show_evening_keeps_feed_and_chains(self):
        stamp = dt.datetime(2027, 1, 1, 20, 0, tzinfo=recorder.KST)
        with tempfile.NamedTemporaryFile("r", suffix=".txt") as out, \
             mock.patch.dict(os.environ, {"GITHUB_OUTPUT": out.name}), \
             mock.patch.object(recorder, "now_kst", return_value=stamp), \
             mock.patch.object(recorder, "shows_on", return_value=[]), \
             mock.patch.object(recorder, "feed_only") as feed, \
             mock.patch.object(recorder, "merge_and_push") as save:
            recorder.main()
            save.assert_not_called()
            self.assertEqual(feed.call_args.args[0], dt.datetime(2027, 1, 2, 0, 31, tzinfo=recorder.KST))
            self.assertIn(f"next_minutes={recorder.CHAIN_MAX}", pathlib.Path(out.name).read_text())

    def test_feed_only_publishes_every_two_minutes_without_records(self):
        t0 = dt.datetime(2027, 1, 1, 3, 0, tzinfo=recorder.KST)
        ticks = [t0 + dt.timedelta(minutes=k) for k in range(6)]
        with mock.patch.object(recorder, "now_kst", side_effect=ticks), \
             mock.patch.object(recorder, "live_tail", return_value=[]), \
             mock.patch.object(recorder, "fetch", side_effect=[900, 899, 898, 897, 896]), \
             mock.patch.object(recorder.time, "sleep"), \
             mock.patch.object(recorder, "save_floor") as floor, \
             mock.patch.object(recorder, "merge_and_push") as save, \
             mock.patch.object(recorder, "push_live") as push:
            recorder.feed_only(ticks[5], "시험")
            save.assert_not_called()
            floor.assert_not_called()
            self.assertEqual(push.call_count, 3)  # 03:00, 03:02, 03:04
            self.assertEqual([v for _, v in push.call_args.args[0]], [900, 899, 898, 897, 896])

    def test_feed_only_continues_published_tail_and_takes_morning_floor(self):
        t0 = dt.datetime(2027, 1, 1, 5, 1, tzinfo=recorder.KST)
        old = [[int((t0 - dt.timedelta(minutes=k)).timestamp() * 1000), 50] for k in (40, 3, 2, 1)]
        ticks = [t0, t0 + dt.timedelta(minutes=1)]
        with tempfile.TemporaryDirectory() as tmp, \
             mock.patch.object(recorder, "now_kst", side_effect=ticks), \
             mock.patch.object(recorder, "live_tail", return_value=old), \
             mock.patch.object(recorder, "fetch", return_value=40), \
             mock.patch.object(recorder.time, "sleep"), \
             mock.patch.object(recorder, "save_floor") as floor, \
             mock.patch.object(recorder, "reset_live_branch"), \
             mock.patch.object(recorder, "push_live") as push:
            cwd = os.getcwd()
            os.chdir(tmp)
            try:
                recorder.feed_only(ticks[1], "시험")
            finally:
                os.chdir(cwd)
            floor.assert_called_once()
            # odd minute but first sample of this run: published at once, older than 30 min dropped
            self.assertEqual([v for _, v in push.call_args.args[0]], [50, 50, 50, 40])

    def test_morning_run_on_show_day_waits_for_1300_then_records_today(self):
        early = dt.datetime(2026, 11, 29, 12, 50, tzinfo=recorder.KST)
        one = dt.datetime(2026, 11, 29, 13, 0, 5, tzinfo=recorder.KST)
        ticks = [early, early, one, one, one + dt.timedelta(minutes=1)]
        with mock.patch.object(recorder, "RUN_MINUTES", 1), \
             mock.patch.object(recorder, "now_kst", side_effect=ticks), \
             mock.patch.object(recorder, "shows_on", return_value=[{"title": "낮 공연"}]), \
             mock.patch.object(recorder, "save_forecast"), \
             mock.patch.object(recorder, "night_log", return_value={}), \
             mock.patch.object(recorder, "fetch", return_value=1500), \
             mock.patch.object(recorder.time, "sleep"), \
             mock.patch.object(recorder, "feed_only") as feed, \
             mock.patch.object(recorder, "merge_and_push") as save:
            recorder.main()
            self.assertEqual(feed.call_args.args[0], dt.datetime(2026, 11, 29, 13, 0, 5, tzinfo=recorder.KST))
            self.assertEqual(save.call_args.args[0], dt.date(2026, 11, 29))
            self.assertEqual(save.call_args.args[2], {780: 1500})

    def test_very_early_run_hands_over_instead_of_waiting_past_job_limit(self):
        early = dt.datetime(2026, 11, 29, 5, 0, tzinfo=recorder.KST)
        with tempfile.NamedTemporaryFile("r", suffix=".txt") as out, \
             mock.patch.dict(os.environ, {"GITHUB_OUTPUT": out.name}), \
             mock.patch.object(recorder, "now_kst", return_value=early), \
             mock.patch.object(recorder, "shows_on", return_value=[{"title": "낮 공연"}]), \
             mock.patch.object(recorder, "feed_only") as feed, \
             mock.patch.object(recorder, "merge_and_push") as save:
            recorder.main()
            save.assert_not_called()
            self.assertEqual(feed.call_args.args[0], early + dt.timedelta(minutes=recorder.WAIT_MAX))
            self.assertIn(f"next_minutes={recorder.CHAIN_MAX}", pathlib.Path(out.name).read_text())

    def test_all_failures_raise_and_partial_samples_are_saved(self):
        stamp = dt.datetime(2026, 11, 27, 21, tzinfo=recorder.KST)
        for responses in ([TimeoutError()] * 3, [1000, TimeoutError(), TimeoutError()]):
            ticks = [stamp, stamp, stamp + dt.timedelta(minutes=1),
                     stamp + dt.timedelta(minutes=2), stamp + dt.timedelta(minutes=3)]
            with mock.patch.object(recorder, "RUN_MINUTES", 3), \
                 mock.patch.object(recorder, "now_kst", side_effect=ticks), \
                 mock.patch.object(recorder, "shows_on", return_value=[{"title": "밤 공연"}]), \
                 mock.patch.object(recorder, "fetch", side_effect=responses), \
                 mock.patch.object(recorder.time, "sleep"), \
                 mock.patch.object(recorder, "merge_and_push") as save:
                with self.assertRaises(RuntimeError):
                    recorder.main()
                self.assertEqual(save.call_count, int(isinstance(responses[0], int)))

    def test_all_ui_venues_are_included(self):
        halls = ["KSPO DOME", "올림픽홀", "핸드볼경기장", "우리금융아트홀",
                 "K-아트홀", "88잔디마당", "뮤즈라이브"]
        events = [dict(evtSeq=i, title=name, plc=name, beginDt="2026-11-27",
                       endDt="2026-11-27") for i, name in enumerate(halls, 1)]
        text = json.dumps({"months": {"202611": [events]}})
        with mock.patch.object(pathlib.Path, "read_text", return_value=text):
            self.assertEqual(len(recorder.shows_on(dt.date(2026, 11, 27))), len(halls))


@mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": ""})
class EnrichmentTests(unittest.TestCase):
    def test_kopis_retries_only_https(self):
        source = (ROOT / "scripts/kopis_enrich.py").read_text(encoding="utf-8-sig")
        scope = {}
        with mock.patch.dict(os.environ, {"KOPIS_SERVICE_KEY": "fake-test-key"}):
            exec(compile(source.split("# --- official schedule")[0], "kopis", "exec"), scope)
        response = mock.MagicMock()
        response.__enter__.return_value.read.return_value = b"<dbs/>"
        with mock.patch.object(scope["OPENER"], "open", side_effect=[urllib.error.URLError("offline"), response]) as request, \
             mock.patch("time.sleep"):
            scope["get"]("pblprfr")
        self.assertTrue(all(call.args[0].full_url.startswith("https://")
                            for call in request.call_args_list))
        with self.assertRaises(RuntimeError):
            scope["HTTPSRedirectHandler"]().redirect_request(
                None, None, 302, "redirect", {}, "http://www.kopis.or.kr")

    def run_ticket(self, body=None, error=None):
        snapshot = {"months": {"202611": [[{
            "evtSeq": 1, "title": "공연", "ndTm": "",
            "evtLink": "https://nol.yanolja.com/ticket/products/123",
        }]]}}
        with tempfile.TemporaryDirectory() as folder:
            prior = pathlib.Path.cwd()
            os.chdir(folder)
            try:
                pathlib.Path("schedule.json").write_text(json.dumps(snapshot), encoding="utf-8")
                response = mock.MagicMock()
                response.__enter__.return_value.read.return_value = body or b""
                with mock.patch("urllib.request.urlopen", return_value=response, side_effect=error), \
                     mock.patch("time.sleep"):
                    runpy.run_path(str(ROOT / "scripts/ticket_runtime.py"))
                return json.loads(pathlib.Path("schedule.json").read_text(encoding="utf-8"))
            finally:
                os.chdir(prior)

    def test_ticket_total_failure_and_format_failure_raise(self):
        with self.assertRaises(RuntimeError):
            self.run_ticket(error=TimeoutError())
        with self.assertRaises(RuntimeError):
            self.run_ticket(body=b"<html>changed page</html>")

    def test_missing_runtime_and_valid_runtime(self):
        result = self.run_ticket(body=b'{"runningTime":""}')
        self.assertEqual(result["months"]["202611"][0][0]["ndTm"], "")
        result = self.run_ticket(body=b'{"runningTime":"120"}')
        self.assertEqual(result["months"]["202611"][0][0]["ndTm"], "120분")


if __name__ == "__main__":
    with mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": ""}), contextlib.redirect_stdout(io.StringIO()):
        unittest.main()


class DecisionLogTest(unittest.TestCase):
    def test_pre_range_logged_once_with_full_date(self):
        log = {}
        now = recorder.dt.datetime(2026, 11, 29, 18, 40, tzinfo=recorder.KST)
        item = {"at": "18:40", "end": "19:10", "range": "20:30~21:05"}
        self.assertTrue(recorder.log_decisions(log, now, {"preRanges": [item]}))
        self.assertEqual(log["preRange 19:10"]["loggedAt"], "2026-11-29 18:40")
        self.assertFalse(recorder.log_decisions(log, now, {"preRanges": [item], "onset": "19:52"}))
        self.assertEqual(log["onset"]["loggedAt"], "2026-11-29 18:40")


class RepositorySafetyTest(unittest.TestCase):
    def test_writers_never_touch_git_outside_actions(self):
        self.assertNotEqual(os.environ.get("GITHUB_ACTIONS"), "true")
        with mock.patch.object(recorder.subprocess, "run") as run, mock.patch.object(recorder, "fetch", return_value=1000):
            recorder.merge_and_push(dt.date(2026, 11, 29), [], {800: 1000}, {})
            recorder.save_floor(dt.datetime(2026, 11, 29, 5, tzinfo=recorder.KST))
            recorder.save_forecast(dt.date(2026, 11, 29), [])
            run.assert_not_called()


class DarkDayTest(unittest.TestCase):
    def test_long_run_dark_monday_is_not_recorded(self):
        show = {"evtSeq": 9, "title": "공연", "plc": "올림픽공원 우리금융아트홀", "beginDt": "2026-11-28",
                "endDt": "2027-01-03", "tm": "수목금 19시 30분 / 토 15시, 19시 / 일 14시", "ndTm": "120분"}
        with mock.patch.object(recorder, "shows_on", return_value=[show]):
            self.assertEqual(recorder.playing_on(dt.date(2026, 11, 30)), [])
            self.assertEqual(len(recorder.playing_on(dt.date(2026, 12, 2))), 1)
