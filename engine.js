/* Parking signals and the July 2024 archive. All event times are in Seoul. */
(() => {
  'use strict';

  const MIN = 60000;
  const SEOUL = 9 * 60 * MIN;
  const BASE = Date.parse('2024-07-20T15:00:00+09:00');
  const SURGE = 60;
  const CALM = 25;
  const DURATION = 45;
  // First-estimate ranges (minutes after the surge) from the 2025 backtest, leave-one-out over 98 show nights.
  // Only 우리금융아트홀 beat the shared range (inside range 7→19 of 25 nights); KSPO DOME and 올림픽홀 did
  // not (15/28 vs 19/28, 11/21 vs 13/21), so they keep the shared 30–65.
  const EXIT_RANGES = [
    { match: /우리금융/, from: 15, to: 45, note: '2025년 우리금융아트홀 공연 밤 25일 중 19일이 이 범위 안에 풀렸어요.' },
  ];
  const SHARED_RANGE = { from: 30, to: 65, note: '2025년 저녁 공연 98일 중 50일이 이 범위 안에 풀렸어요.' };
  // Month-by-month test on 2025 (fit on earlier months, predict the next; 69 nights): inside ±17.5 min 44/69 vs 27/69
  // for a fixed 45 min, mean error 18.7 vs 24.8 min. (Older figure, rule chosen on the same nights:
  // Queue estimate, fitted on the 2025 backtest (98 show nights, leave-one-out: inside ±17.5 min 71/98 vs 62/98
  // for the ranges above, mean error 13.9 vs 20.4 min). minutes to clear = A + P·cars parked + O·first-15-min outflow.
  // cars parked = count at the surge − the morning floor; a later show whose cars only start leaving more than
  // 65 min after the surge is taken out (its own wave comes later); one ending sooner stays in the queue.
  const QUEUE = { a: -8.6, parked: 0.0317, out15: 0.138, half: 17.5, apart: 65 };
  // Before the surge: 30 min before a show's scheduled end, cars still parked say a little more than the schedule.
  // minutes from scheduled end to clear = A + P·(count − floor) + S·[우리금융아트홀]. Month-by-month test on 2025
  // (fit on earlier months, predict the next; 49 nights): mean error 28.9 vs 34.6 min for venue medians. Most of the
  // error is when the show really ends, so the range is wide and longer on the late side: −25 to +35 min held 34/49.
  const PRE = { a: 30.1, parked: 0.0444, small: -16.6, early: 25, late: 35, lead: 30, hold: 90 };
  const DEFAULT_FLOOR = 1040; // API count around 05:00 with the lots empty (2026-11-24 02:00 probe: 1,038)
  const VENUE_WAVES = [
    { match: /KSPO/, name: 'KSPO DOME', cars: 666, lag: 40 },
    { match: /올림픽홀/, name: '올림픽홀', cars: 417, lag: 40 },
    { match: /우리금융/, name: '우리금융아트홀', cars: 166, lag: 10 },
  ];
  const OTHER_WAVE = { name: '다른 공연장', cars: 300, lag: 30 };
  let liveFloor = DEFAULT_FLOOR, activeFloor = DEFAULT_FLOOR;
  const RECONSTRUCTED_RECORD = '2025-12-06';
  // The record experience always opens on this measured night first, so new nights never replace it.
  const DEFAULT_RECORD = '2026-11-29';
  const RECORDS_MAIN = 'https://raw.githubusercontent.com/chxnhxxx/olpark-exit-clock/main/records/';
  const API = 'https://www.ksponco.or.kr/online/main/parkingorsApi.do?apiKey=PARKING21803504';
  const SCHEDULE = 'https://www.ksponco.or.kr/olympicpark/eventInfo/eventInfoListAjax.es';
  const archive = window.PATTERN_2024.d20.v;
  const patternStart = archive.findIndex((value, index) => index > 0 && archive[index - 1] - value >= SURGE);
  const recordedShows = [
    { title: '올림픽홀 공연', plc: '올림픽홀', start: BASE + 180 * MIN, end: BASE + 300 * MIN, endEstimated: false },
    { title: 'KSPO DOME 공연', plc: 'KSPO DOME', start: BASE + 180 * MIN, end: BASE + 330 * MIN, endEstimated: false },
  ];
  const listeners = new Set();
  const clock = time => new Date(time + SEOUL).toISOString().slice(11, 16);
  const dayKey = time => new Date(time + SEOUL).toISOString().slice(0, 10);
  const ARCHIVE_SOURCE = {
    id: '2024-07-20', kind: 'archive', label: '2024.07.20(토) 입출차 재현', base: BASE, first: 300, last: 450, start: 380,
    steps: [300, 380, 420], shows: recordedShows,
    samples: Array.from({ length: 451 }, (_, m) => {
      const i = Math.floor(m / 5), mix = m % 5 / 5;
      return [BASE + m * MIN, Math.round(archive[i] + ((archive[i + 1] ?? archive[i]) - archive[i]) * mix)];
    }),
  };
  let source = ARCHIVE_SOURCE, recordLoad = null;
  let demo = false, started = false, playing = false, minute = 380;
  let player, generation = 0, polling = false, loadingShows = false;
  let lastOk = 0, liveErr = false, schedErr = false, scheduleDay = '', lastScheduleTry = 0;
  let liveShows = [], liveSamples = [], latestState, liveGo = null;
  // 5-minute samples of tonight from the recorder (live.json `anchors`): lets a screen opened after a show's end
  // still use the count 30 min before that end. Kept apart from liveSamples so 'how long watched' stays honest.
  let feedAnchors = [];
  let selectionScope = '', selectedKey = null;

  function cached(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
    catch { return fallback; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Storage is optional. */ }
  }
  const stored = cached('olpark_samples', []);
  if (Array.isArray(stored)) {
    const time = Date.now();
    liveSamples = stored.filter(s => Array.isArray(s) && Number.isFinite(s[0]) &&
      Number.isInteger(s[1]) && s[1] >= 0 && s[0] <= time && time - s[0] < 180 * MIN)
      .sort((a, b) => a[0] - b[0]);
    lastOk = liveSamples.at(-1)?.[0] || 0;
  }

  const DAYS = '일월화수목금토';
  // Fixed-date public holidays (MM-DD). Lunar holidays move every year and are not inferred.
  const HOLIDAYS = new Set(['01-01', '03-01', '05-05', '06-06', '08-15', '10-03', '10-09', '12-25']);
  // Lunar holidays, substitute holidays and election days through 2028 (fixed list, no upkeep needed).
  const HOLIDAY_DATES = new Set([
    '2026-02-16', '2026-02-17', '2026-02-18', '2026-03-02', '2026-05-24', '2026-05-25', '2026-06-03', '2026-08-17',
    '2026-09-24', '2026-09-25', '2026-09-26', '2026-10-05',
    '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-05-13', '2027-08-16', '2027-09-14', '2027-09-15',
    '2027-09-16', '2027-10-04', '2027-10-11', '2027-12-27',
    '2028-01-26', '2028-01-27', '2028-01-28', '2028-04-12', '2028-05-02', '2028-10-02', '2028-10-04',
  ]);
  const isHoliday = day => HOLIDAYS.has(day.slice(5)) || HOLIDAY_DATES.has(day);
  const closed = /휴연|휴관|공연\s*없음|공연\s*없습니다|공연\s*취소/;
  function timesIn(text) {
    // The institution uses 7:30PM, 9:00:00PM, 오후 7시 30분, and multiple slots in one clause.
    const timePattern = /(?<!\d)(?:(오전|오후)\s*)?(\d{1,2})(?:(?:\s*:\s*(\d{2})(?::\d{2})?|\s*시(?:\s*(\d{1,2})\s*분)?)(?:\s*(am|pm))?|\s*(am|pm)|(?!\d))/gi;
    const times = [];
    for (const m of text.matchAll(timePattern)) {
      let h = Number(m[2]);
      const minute = Number(m[3] || m[4] || 0);
      const period = (m[1] || m[5] || m[6] || '').toLowerCase();
      if (!period && !m[0].includes('시') && m[3] === undefined) continue;
      if (minute > 59 || h > 23 || (period && (h < 1 || h > 12))) continue;
      if (period) h = h % 12 + (period === '오후' || period === 'pm' ? 12 : 0);
      else if (h > 0 && h < 9 && m[0].includes('시')) h += 12;
      times.push({ minute: h * 60 + minute, index: m.index, tail: m.index + m[0].length });
    }
    const slots = [];
    for (let i = 0; i < times.length; i++) {
      const a = times[i], b = times[i + 1];
      const finish = b && b.minute + (b.minute < a.minute ? 1440 : 0);
      if (b && finish > a.minute && finish - a.minute <= 12 * 60 &&
          /^\s*[~～–—-]\s*$/.test(text.slice(a.tail, b.index))) {
        slots.push({ start: a.minute, end: finish });
        i++;
      } else slots.push({ start: a.minute, end: null });
    }
    return slots;
  }

  function weeklySlots(text, day) {
    // Ranges may wrap around the end of the week. Commas can also separate two times.
    // "평일(수), (목), (금)" and "(월,화 휴관)": drop the brackets so the listed days become anchors.
    const normalized = text.replace(/\(\s*([일월화수목금토](?:요일)?(?:\s*[,·~～–-]\s*[일월화수목금토](?:요일)?)*)\s*\)/g, ' $1 ')
      .replace(/([일월화수목금토])(?:요일)?\s*[~～–-]\s*([일월화수목금토])(?:요일)?/g,
      (_, from, to) => {
        let range = from, i = DAYS.indexOf(from);
        while (DAYS[i] !== to) { i = (i + 1) % 7; range += DAYS[i]; }
        return range;
      }).replace(/([일월화수목금토])(?:요일)?\s*[,·]\s*(?=[일월화수목금토](?:요일)?(?:\s|[,·]))/g, '$1')
      // "평일 수목금" (from "평일(수), (목), (금)"): the listed days narrow 평일/주말.
      .replace(/(평일|주말)\s+(?=[월화수목금토일]+(?:요일)?(?:\s|[:：/()]))/g, '');
    const anchors = [...normalized.matchAll(/(?<![가-힣\d])(?:매주\s*)?(평일|주말|공휴일|휴일|HOL|[월화수목금토일]+)(?:요일)?(?=\s|[:：/(),·]|$)/gi)];
    if (!anchors.length) return closed.test(normalized) ? [] : timesIn(normalized);
    const weekday = DAYS[new Date(day + 'T00:00:00Z').getUTCDay()];
    const isHolidayWord = word => /^(?:공휴일|휴일|hol)$/i.test(word);
    // On a public holiday, a holiday clause replaces the weekday's own clause.
    const holiday = isHoliday(day) && anchors.some(a => isHolidayWord(a[1]));
    const clauseOf = i => normalized.slice(anchors[i].index + anchors[i][0].length, anchors[i + 1]?.index);
    const common = timesIn(normalized.slice(0, anchors[0].index));
    const slots = [];
    let matched = false;
    for (let i = 0; i < anchors.length; ++i) {
      const word = anchors[i][1];
      const hit = holiday ? isHolidayWord(word) : !isHolidayWord(word) &&
        word.replace('평일', '월화수목금').replace('주말', '토일').includes(weekday);
      if (!hit) continue;
      matched = true;
      // "주말 및 공휴일 14시", "토, 공휴일 14시": a clause with only a connector shares the next clause's times.
      let j = i, clause = clauseOf(j);
      while (/^[\s,·및와과&/]*$/.test(clause) && j + 1 < anchors.length) clause = clauseOf(++j);
      if (closed.test(clause)) return [];
      slots.push(...timesIn(clause));
    }
    return matched ? slots : common;
  }
  function sessionMinutes(item, day) {
    const text = String(item.tm || '').normalize('NFKC').trim();
    if (!text) return [null];
    const pattern = /(?<![\d:])(?:(\d{4})\s*(?:년\s*|[.\/-]\s*))?(\d{1,2})\s*(?:월\s*|[.\/]\s*)(\d{1,2})(?![\d:])\s*일?\.?\s*(?:\(\s*(?:[월화수목금토일](?:요일)?|[A-Z]{3})?\s*\)|(?:[월화수목금토일](?:요일)?|MON|TUE|WED|THU|FRI|SAT|SUN)(?=\s|\d))?/gi;
    // Expand a range whose second date omits its month.
    const normalized = text.replace(/(\d{1,2})월\s*(\d{1,2})일?\s*([~～–])\s*(\d{1,2})일/g, '$1월 $2일$3$1월 $4일');
    const anchors = [...normalized.matchAll(pattern)];
    const slotsFor = clause => {
      const slots = weeklySlots(clause, day);
      if (slots.length || closed.test(clause) || /(?:평일|주말|[월화수목금토일](?:요일)?)(?=\s|[:：/()])/.test(clause)) return slots;
      return [null]; // An event with an unspecified time can still be selected.
    };
    if (!anchors.length) return slotsFor(normalized);
    const dates = anchors.map(a => {
      let year = Number(a[1] || item.beginDt.slice(0, 4));
      if (!a[1] && item.endDt.slice(0, 4) !== item.beginDt.slice(0, 4) && +a[2] < +item.beginDt.slice(5, 7)) year++;
      const date = year + '-' + a[2].padStart(2, '0') + '-' + a[3].padStart(2, '0');
      if (date >= item.beginDt && date <= item.endDt) return date;
      // A mistyped month ("1월 15일" for an 11/13~15 run): keep the day if it fits the run's own months.
      const fix = [item.beginDt, item.endDt].map(d => d.slice(0, 8) + a[3].padStart(2, '0'))
        .find(d => d >= item.beginDt && d <= item.endDt);
      return fix || date;
    });
    const sessions = [];
    for (let i = 0; i < anchors.length; ++i) {
      const a = anchors[i], next = anchors[i + 1];
      let clause = normalized.slice(a.index + a[0].length, next?.index);
      if (next && /^\s*(?:~|～|–|-|부터)\s*$/.test(clause)) {
        if (day >= dates[i] && day <= dates[i + 1]) {
          clause = normalized.slice(next.index + next[0].length, anchors[i + 2]?.index);
          sessions.push(...slotsFor(clause));
        }
        ++i;
      } else if (dates[i] === day) {
        sessions.push(...slotsFor(clause));
      }
    }
    if (sessions.length) return sessions;
    if (dates.includes(day)) return []; // Includes explicit closure dates.
    const prefix = normalized.slice(0, anchors[0].index);
    if (timesIn(prefix).length) return slotsFor(prefix);
    // A malformed out-of-range date in the publisher's list cannot establish a start time.
    return dates.some(date => date < item.beginDt || date > item.endDt) ? [null] : [];
  }
  function sessionsFor(item, day) {
    const slots = sessionMinutes(item, day), text = String(item.tm || '');
    // KOPIS 공연시간 fills a day the official text gives no time for: an unknown time, or a weekday the
    // weekly text never mentions. Days the official text closes or lists by date stay as they are.
    const unknown = slots.length === 1 && slots[0] === null;
    const dated = /\d{1,2}\s*(?:월|[.\/])\s*\d{1,2}/.test(text);
    const unmentioned = !slots.length && !closed.test(text) && !dated;
    // The first and last day of a run always has a show, even when a weekly text skips that weekday
    // (a Monday run end on a holiday). Show it with an unknown time rather than hiding it.
    // A pure date list ("10월 10일(토) 6PM" for a 10/9~11 run) names every show day, so it is left alone.
    const weekly = /(?:^|[\s/|])(?:평일|주말|[월화수목금토일](?:요일)?)(?=\s*[,·~～-]|\s*\d)/.test(text.normalize('NFKC'));
    const edge = (!dated || weekly) && (day === item.beginDt || day === item.endDt);
    if (!item.tmKopis || !(unknown || unmentioned)) return { slots: !slots.length && edge ? [null] : slots, source: '' };
    const alt = sessionMinutes({ ...item, tm: String(item.tmKopis).replace(/HOL\s*\([^)]*\)/gi, '') }, day);
    return alt.some(Boolean) ? { slots: alt.filter(Boolean), source: '공연예술통합전산망 공연시간' } : { slots: !slots.length && edge ? [null] : slots, source: '' };
  }
  function showKey(show) {
    return JSON.stringify([show.evtSeq ?? show.title, show.plc, show.start ?? show.day ?? null]);
  }
  function showsForDay(rows, day) {
    if (!Array.isArray(rows) || !/^\d{4}-\d\d-\d\d$/.test(day)) return [];
    const midnight = Date.parse(day + 'T00:00:00+09:00'), shows = new Map();
    for (const item of rows.flat(Infinity)) {
      if (!item || !item.beginDt || !item.endDt || item.beginDt > day || item.endDt < day ||
          typeof item.plc !== 'string' || !item.plc.trim() || !item.title || item.delYn === 'Y') continue;
      const rawDuration = String(item.ndTm || '').trim();
      const duration = /(?:(\d+)\s*시간(?:\s*(\d+)\s*분)?|(\d{1,3})\s*분)/.exec(rawDuration);
      const published = duration ? Number(duration[1] || 0) * 60 + Number(duration[2] || duration[3] || 0) : null;
      // No published running time: assume a typical concert length so the night can still be guided.
      const minutes = published || (/KSPO|DOME|체조/i.test(item.plc) ? 150 : 120);
      // Festivals end stage by stage; a single assumed end time would hide their biggest exits.
      const festival = /페스티벌|페스타|festival|fest\b|축제/i.test(item.title) || /잔디마당|[,·]|\s및\s/.test(item.plc);
      const { slots, source: timeSource } = sessionsFor(item, day);
      for (const slot of slots) {
        const start = slot === null ? null : midnight + slot.start * MIN;
        const explicitEnd = slot?.end === null || slot?.end === undefined ? null : midnight + slot.end * MIN;
        const endBasis = explicitEnd ? '공식 일정의 종료 시각' : !published ? '일반 러닝타임 추정' :
          /^NOL티켓/.test(item.ndTmSource || '') ? 'NOL티켓의 공연 소요시간' :
          /^KOPIS/.test(item.ndTmSource || '') ? '공연예술통합전산망의 공연 소요시간' : '공식 일정의 공연 소요시간';
        const show = { evtSeq: item.evtSeq ?? null, title: item.title.normalize('NFKC').replace(/\s+/g, ' ').trim(), plc: item.plc.trim(),
          genre: item.cultureGenre || '', day, start, festival,
          end: explicitEnd ?? (start === null || (festival && !published) ? null : start + minutes * MIN),
          endBasis, endEstimated: !explicitEnd && (!published || /약|예상|내외/.test(rawDuration)),
          endDefault: !explicitEnd && !published, tm: item.tm || '', ndTm: rawDuration, timeSource };
        shows.set(showKey(show), show);
      }
    }
    return [...shows.values()].sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity) ||
      a.plc.localeCompare(b.plc, 'ko') || a.title.localeCompare(b.title, 'ko'));
  }

  async function fetchJSON(url, options = {}) {
    const { timeout = 9000, ...request } = options;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(url, { cache: 'no-store', ...request, signal: controller.signal });
      if (!response.ok) throw Error(String(response.status));
      return await response.json();
    } finally { clearTimeout(timer); }
  }
  async function loadShows() {
    if (demo || loadingShows) return;
    const token = generation, timestamp = Date.now(), day = dayKey(timestamp);
    const previousDay = dayKey(timestamp - 24 * 60 * MIN);
    const months = [...new Set([previousDay, day].map(d => d.slice(0, 7).replace('-', '')))];
    loadingShows = true;
    lastScheduleTry = timestamp;
    try {
      let snapshot;
      try { snapshot = await window.parkSchedule.load(); }
      catch { /* The public schedule API is the secondary source. */ }
      const rows = await Promise.all(months.map(async ym => {
        const rows = snapshot?.months?.[ym];
        if (Array.isArray(rows)) return rows;
        const response = await fetchJSON(SCHEDULE, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nowYM: ym, plcCd: '' }),
        });
        if (!Array.isArray(response)) throw Error('schedule format');
        return response;
      }));
      if (generation !== token) return;
      liveShows = relevantShows([...showsForDay(rows, previousDay), ...showsForDay(rows, day)], timestamp);
      scheduleDay = day;
      schedErr = false;
      save('olpark_shows', { day, shows: liveShows });
    } catch {
      if (generation !== token) return;
      const record = cached('olpark_shows', null);
      if ([day, previousDay].includes(record?.day) && Array.isArray(record.shows)) {
        // Legacy caches inferred a duration when none was published. Surface that uncertainty.
        liveShows = record.shows.filter(show => show?.title && show.plc).map(show => ({
          ...show, day: show.day || record.day, endEstimated: show.endEstimated ?? Boolean(show.end),
        }));
        liveShows = relevantShows(liveShows, timestamp);
        scheduleDay = record.day;
      }
      schedErr = true;
    } finally {
      if (generation === token) { loadingShows = false; emit(); }
    }
  }

  function relevantShows(shows, time) {
    const day = dayKey(time);
    return shows.filter(show => (show.day || (show.start && dayKey(show.start))) === day ||
      (show.end && show.end + 110 * MIN >= time && show.start <= time));
  }

  async function poll() {
    if (demo || polling) return;
    const token = generation;
    polling = true;
    try {
      const data = await fetchJSON(API);
      const raw = data?.[0]?.parking_sum;
      if ((typeof raw !== 'number' && typeof raw !== 'string') || !String(raw).trim()) throw Error('missing count');
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value < 0) throw Error('invalid count');
      if (generation !== token) return;
      lastOk = Date.now();
      liveSamples = liveSamples.filter(s => lastOk - s[0] < 180 * MIN);
      if (liveSamples.length && lastOk - liveSamples.at(-1)[0] < 1000) liveSamples.pop();
      liveSamples.push([lastOk, value]);
      save('olpark_samples', liveSamples);
      liveErr = false;
    } catch { if (generation === token) liveErr = true; }
    finally { if (generation === token) { polling = false; emit(); } }
  }

  // A long gap starts a new observation window. It cannot provide a five-minute change.
  function continuous(samples) {
    for (let i = samples.length - 1; i > 0; --i) {
      if (samples[i][0] - samples[i - 1][0] >= 6 * MIN) return samples.slice(i);
    }
    return samples;
  }
  function sampleAt(samples, time) {
    for (let i = samples.length - 1; i >= 0; --i) {
      if (samples[i][0] <= time + MIN / 2) return time - samples[i][0] < 1.5 * MIN ? samples[i] : null;
    }
    return null;
  }
  function dropAt(samples, time) {
    const a = sampleAt(samples, time - 5 * MIN), b = sampleAt(samples, time);
    if (!a || !b || b[0] - a[0] < 4 * MIN || b[0] - a[0] > 6.5 * MIN) return null;
    const delta = Math.round((a[1] - b[1]) * 5 * MIN / (b[0] - a[0]));
    return Math.abs(delta) <= 400 ? delta : null;
  }
  // A second exit wave (e.g. a later show ending) starts its own onset instead of reusing
  // the first wave's, so a stale onset can't flip the screen to "go" mid-surge.
  function waveStart(times) {
    let i = times.length - 1;
    while (i > 0 && times[i] - times[i - 1] <= 15 * MIN) --i;
    return times.length ? times[i] : null;
  }
  // Exit surges count as show traffic only from 15 min before a show's end to 150 min after.
  // false = no show near this time; null = a show today has no usable time, so don't suppress.
  function nearShow(shows, t) {
    let unknown = false;
    for (const show of shows) {
      const end = show.festival && show.end === null ? null : show.end ?? (show.start ? show.start + 120 * MIN : null);
      if (end === null) { unknown = true; continue; }
      if (t >= end - 45 * MIN && t <= end + 150 * MIN) return true;
    }
    return unknown ? null : false;
  }
  // The show behind a surge: the latest one ending between 150 min before and 15 min after it.
  // The show whose audience sets the clear time: of the shows ending next (within 30 min of the first to end, kept for
  // 60 min after its end while its cars wait to leave), the last big-hall one (a small hall only when nothing bigger
  // ends then). Same choice as the backtest's ending show.
  function preTarget(shows, t) {
    const next = shows.filter(x => x.start && x.end && x.start <= t && x.end >= t - PRE.hold * MIN).sort((a, b) => a.end - b.end);
    if (!next.length) return null;
    const group = next.filter(x => x.end <= next[0].end + 30 * MIN);
    const big = group.filter(x => !/우리금융/.test(x.plc || ''));
    return (big.length ? big : group).sort((a, b) => b.end - a.end)[0];
  }
  function preEstimate(samples, shows, t, floor = activeFloor, only = null) {
    const show = only ? (only.start && only.end && only.start <= t && only.end >= t - PRE.hold * MIN ? only : null) : preTarget(shows, t);
    if (!show || floor === null || t < show.end - PRE.lead * MIN) return null;
    // A small hall ending while a big show's audience is still arriving: the parked cars are not its audience.
    if (/우리금융/.test(show.plc || '') && shows.some(x => x !== show && !/우리금융/.test(x.plc || '') && x.start &&
      x.start > show.end - 180 * MIN && x.start <= show.end + 180 * MIN)) return null;
    const at = sampleAt(samples, show.end - PRE.lead * MIN) || (demo ? null : sampleAt(feedAnchors, show.end - PRE.lead * MIN)) ||
      (t < show.end ? samples.at(-1) : null);
    if (!at) return null;
    const parked = Math.max(0, at[1] - floor);
    const minutes = PRE.a + PRE.parked * parked + (/우리금융/.test(show.plc || '') ? PRE.small : 0);
    return { show, at: at[0], parked, from: show.end + Math.round(minutes - PRE.early) * MIN, to: show.end + Math.round(minutes + PRE.late) * MIN };
  }
  // Schedule-only range (the same as the forecast saved at 13:00): scheduled end + venue delay + venue range.
  // Used whenever live data can't give one yet, so the screen always shows a time instead of "checking".
  function schedRange(shows, t, only = null) {
    const ranges = (only ? [only] : shows).filter(x => x.start && x.end && x.start <= t && x.end <= t + 4 * 60 * MIN).map(show => {
      const wave = VENUE_WAVES.find(w => w.match.test(show.plc || '')) || OTHER_WAVE, surge = show.end + wave.lag * MIN;
      const r = exitRange([show], surge);
      return { show, from: surge + r.from * MIN, to: surge + r.to * MIN };
    }).filter(r => r.to > t).sort((a, b) => a.show.end - b.show.end);
    if (!ranges.length) return null;
    const big = ranges.filter(r => !/우리금융/.test(r.show.plc || '')), pool = big.length ? big : ranges;
    return pool.filter(r => r.show.end <= pool[0].show.end + 30 * MIN).sort((a, b) => b.show.end - a.show.end)[0];
  }
  function exitRange(shows, onset) {
    const show = shows.filter(x => x.end && x.end >= onset - 150 * MIN && x.end <= onset + 15 * MIN)
      .sort((a, b) => b.end - a.end)[0];
    return EXIT_RANGES.find(r => show && r.match.test(show.plc || '')) || SHARED_RANGE;
  }
  const comma = n => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  function queueEstimate(samples, shows, onset) {
    const s0 = sampleAt(samples, onset), s15 = sampleAt(samples, onset + 15 * MIN);
    if (activeFloor === null || !s0 || !s15) return null;
    let parked = s0[1] - activeFloor;
    const out15 = s0[1] - s15[1], notes = [];
    for (const show of shows) {
      if (!show.end || show.end <= onset) continue;
      const wave = VENUE_WAVES.find(w => w.match.test(show.plc || '')) || OTHER_WAVE;
      const leaves = show.end + wave.lag * MIN;
      if (leaves - onset > QUEUE.apart * MIN) {
        parked -= wave.cars;
        notes.push(`${wave.name} 관객 차는 ${clock(leaves)} 이후 따로 나갈 것으로 봤어요.`);
      } else notes.push(`${wave.name} 공연이 ${clock(show.end)}쯤 끝나 그 관객 차도 이어서 나가요.`);
    }
    parked = Math.max(0, parked);
    const minutes = QUEUE.a + QUEUE.parked * parked + QUEUE.out15 * out15;
    if (!(minutes > 0) || out15 < 0) return null;
    return { from: onset + Math.round(minutes - QUEUE.half) * MIN, to: onset + Math.round(minutes + QUEUE.half) * MIN, parked,
      note: `주차장에 남은 차 약 ${comma(Math.round(parked / 10) * 10)}대와 첫 15분간 주차 대수 순감소 ${comma(out15)}대를 반영했어요. ` + notes.join(' ') };
  }
  // "Cleared" uses the backtest rule exactly: 5-minute windows counted from the surge, the first one
  // that is followed by a second straight window both under CALM.
  function clearedAt(samples, onset) {
    for (let j = 1; j <= 48; j++) {
      const a = dropAt(samples, onset + 5 * j * MIN), b = dropAt(samples, onset + 5 * (j + 1) * MIN);
      if (a !== null && b !== null && a < CALM && b < CALM) return onset + 5 * j * MIN;
    }
    return null;
  }
  function archiveSamples(end) {
    const limit = source.base + end * MIN;
    return source.samples.filter(s => s[0] <= limit);
  }
  function reviewNight(samples, base, shows, floor = activeFloor) {
    const saved = activeFloor;
    activeFloor = floor;
    try { return reviewNightAt(samples, base, shows); } finally { activeFloor = saved; }
  }
  function reviewNightAt(samples, base, shows) {
    const points = [], history = [], surges = [];
    let longest = 0, previous = 779, recommendation = null, firstRange = null, firstOnset = null;
    for (const sample of samples) {
      const [time] = sample, minute = (time - base) / MIN;
      longest = Math.max(longest, minute - previous - 1);
      if (minute - previous >= 6) { history.length = 0; surges.length = 0; }
      previous = minute;
      history.push(sample);
      const drop = dropAt(history, time);
      if (drop !== null && drop >= SURGE) surges.push(time);
      while (surges.length && time - surges[0] > 90 * MIN) surges.shift();
      if (surges.length && (recommendation === null || firstRange === null)) {
        const verdict = decide(history, time, shows, null, drop, waveStart(surges), true);
        if (firstRange === null && verdict.lab === '예상 출발 범위') { firstRange = { minute, text: verdict.big }; firstOnset = waveStart(surges); }
        if (recommendation === null && verdict.tone === 'go') recommendation = minute;
      }
      points.push({ minute, drop });
    }
    const last = points.at(-1).minute;
    const cleared = firstOnset === null ? null : clearedAt(samples, firstOnset);
    return { points, longest, last, recommendation, firstRange, base, shows,
      onset: firstOnset === null ? null : (firstOnset - base) / MIN, cleared: cleared === null ? null : (cleared - base) / MIN };
  }
  async function loadRecordIndex() {
    const results = await Promise.allSettled([
      fetchJSON(RECORDS_MAIN + 'index.json', { timeout: 4000 }),
      fetchJSON('records/index.json', { timeout: 4000 }),
    ]);
    const index = results.find(result => result.status === 'fulfilled' && Array.isArray(result.value?.days));
    if (!index) throw Error('record index unavailable');
    return index.value;
  }
  function parseRecord(doc, day) {
    const kind = doc.kind === 'reconstruction' ? 'reconstruction' : 'measured';
    const base = Date.parse(day + 'T00:00:00+09:00');
    const samples = Array.from(new Map((doc.samples || []).filter(s => Array.isArray(s) && Number.isInteger(s[0]) && s[0] >= 780 && s[0] <= 1470 && Number.isSafeInteger(s[1]) && (kind === 'reconstruction' || s[1] >= 0))).entries())
      .sort((a, b) => a[0] - b[0]).map(([m, v]) => [base + m * MIN, v]);
    return { kind, base, samples };
  }
  // What the app would have shown on a night, from samples available up to each minute (used by the recorder).
  function nightLog(doc, day) {
    const { base, samples } = parseRecord(doc, day);
    if (samples.length < 6) return {};
    const review = reviewNight(samples, base, showsForDay(doc.shows || [], day),
      Number.isFinite(doc.floor) ? doc.floor : DEFAULT_FLOOR);
    const hm = m => m === null ? null : String(Math.floor(m / 60) % 24).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
    const out = {};
    if (review.onset !== null) out.onset = hm(review.onset);
    if (review.firstRange) out.firstRange = { at: hm(review.firstRange.minute), range: review.firstRange.text };
    if (review.recommendation !== null) out.confirmed = hm(review.recommendation);
    if (review.cleared !== null) out.cleared = hm(review.cleared);
    const fl = Number.isFinite(doc.floor) ? doc.floor : DEFAULT_FLOOR;
    for (const sample of samples) {
      const pre = preEstimate(samples.filter(x => x[0] <= sample[0]), showsForDay(doc.shows || [], day), sample[0], fl);
      const key = pre && hm((pre.show.end - base) / MIN);
      if (review.onset !== null && sample[0] >= base + review.onset * MIN) break; // only what was said before the surge
      if (pre && sampleAt(samples, pre.show.end - PRE.lead * MIN) && !(out.preRanges || []).some(x => x.end === key))
        (out.preRanges ||= []).push({ at: hm((pre.at - base) / MIN), show: pre.show.title, end: key,
          parked: pre.parked, range: clock(pre.from) + '~' + clock(pre.to) });
    }
    return out;
  }
  // Before the show: when each audience should start leaving and the range it should clear in, from the
  // schedule alone (end + venue's usual delay, then the venue's 2025 range). Saved ahead by the recorder.
  function nightForecast(doc, day) {
    const shows = showsForDay(doc.shows || [], day).filter(show => show.start !== null);
    return shows.map(show => {
      const wave = VENUE_WAVES.find(w => w.match.test(show.plc)) || OTHER_WAVE;
      const out = { title: show.title, plc: show.plc, start: clock(show.start), end: show.end === null ? null : clock(show.end),
        endBasis: show.end === null ? (show.festival ? '축제: 무대별 종료라 모름' : '모름') : show.endBasis };
      if (show.end === null) return out;
      const surge = show.end + wave.lag * MIN, range = exitRange([show], surge);
      return { ...out, surgeAround: clock(surge), clearRange: clock(surge + range.from * MIN) + '~' + clock(surge + range.to * MIN) };
    });
  }
  async function loadRecord(day) {
    if (!/^\d{4}-\d\d-\d\d$/.test(day || '')) return null;
    const file = day + '.json';
    const doc = day === RECONSTRUCTED_RECORD ? await fetchJSON('records/' + file)
      : await fetchJSON(RECORDS_MAIN + file, { timeout: 4000 }).catch(() => fetchJSON('records/' + file));
    const { kind, base, samples } = parseRecord(doc, day);
    if (samples.length < 30) return null;
    const minuteOf = t => Math.round((t - base) / MIN);
    const first = minuteOf(samples[0][0]), last = minuteOf(samples.at(-1)[0]);
    const onsetSample = samples.find(s => dropAt(samples, s[0]) >= SURGE);
    const onset = onsetSample ? minuteOf(onsetSample[0]) : null;
    const shows = showsForDay(doc.shows || [], day);
    const floor = kind === 'measured' ? (Number.isFinite(doc.floor) ? doc.floor : DEFAULT_FLOOR) : null;
    const review = reviewNight(samples, base, shows, floor);
    const lastEnd = Math.max(0, ...shows.map(show => show.end ? minuteOf(show.end) : 0));
    const clamp = m => Math.max(first, Math.min(last, m));
    const steps = onset === null ? [first, clamp(Math.round((first + last) / 2)), last]
      : [clamp(lastEnd ? Math.min(lastEnd - 10, onset - 1) : onset - 30), clamp(onset),
        clamp(review.recommendation ?? onset + DURATION)];
    const labels = onset === null ? ['처음', '중간', '마지막'] :
      [lastEnd > steps[0] ? '끝나기 전' : '출차 전', '출차 시작', review.recommendation === null ? '그 뒤' : '출발 안내'];
    const [y, m, d] = day.split('-');
    return { id: day, kind, floor, label: `${y}.${m}.${d}(${DAYS[new Date(base + 12 * 3600000).getUTCDay()]}) ${kind === 'reconstruction' ? '입출차 재현 · 부분 자료' : '실측 기록'}`,
      base, first, last, start: onset === null ? steps[1] : clamp(onset + 15), steps, labels, samples, shows, review };
  }
  function rates(samples, end) {
    if (samples.length < 2) return [];
    const changes = samples.filter((s, i) => {
      const previous = samples[i - 1], next = samples[i + 1];
      return !previous || !next || s[1] !== previous[1] ||
        s[0] - previous[0] >= 6 * MIN || next[0] - s[0] >= 6 * MIN;
    });
    const gaps = samples.slice(1).flatMap((s, i) =>
      s[0] - samples[i][0] >= 6 * MIN ? [[samples[i][0], s[0]]] : []);
    function value(time) {
      if (time < changes[0][0] || time > changes.at(-1)[0]) return null;
      if (gaps.some(([start, end]) => time > start && time < end)) return null;
      const i = changes.findIndex(s => s[0] >= time);
      if (i <= 0) return changes[0][1];
      const a = changes[i - 1], b = changes[i];
      return a[1] + (b[1] - a[1]) * (time - a[0]) / (b[0] - a[0]);
    }
    const raw = Array.from({ length: 61 }, (_, i) => {
      const t = end - (60 - i) * MIN, a = value(t - MIN), b = value(t);
      return { t, r: a === null || b === null || Math.abs(a - b) > 80 ? null : Math.max(0, a - b) };
    });
    return raw.map((p, i) => {
      if (p.r === null) return p;
      const near = raw.slice(Math.max(0, i - 1), i + 2).filter(q => q.r !== null);
      return { t: p.t, r: near.reduce((sum, q) => sum + q.r, 0) / near.length };
    });
  }

  // A small-hall show ending while a big show's audience is arriving or seated: its few cars don't make a jam,
  // and the arriving crowd should not be told exits are coming.
  const isBig = show => !/우리금융/.test(show.plc || '');
  const smallBeforeBig = (show, shows) => !isBig(show) && show.end &&
    shows.some(x => x !== show && isBig(x) && x.start && x.start >= show.end - 180 * MIN && x.start <= show.end + 180 * MIN);
  function rangeOf(show) {
    if (!show?.end) return null;
    const wave = VENUE_WAVES.find(w => w.match.test(show.plc || '')) || OTHER_WAVE, surge = show.end + wave.lag * MIN;
    const r = exitRange([show], surge);
    return { show, from: surge + r.from * MIN, to: surge + r.to * MIN };
  }
  function decide(samples, t, shows, selectedShow, d, onset, isReplay = demo) {
    const result = (tone, chip, head, lab, big, after, tip, go = null, alarm = false, extra = {}) =>
      ({ tone, chip, head, lab, big, after, tip, go, alarm, wait: alarm, basis: '', ...extra });
    const short = title => title.length > 18 ? title.slice(0, 18) + '…' : title;
    const mins = x => Math.max(1, Math.ceil((x - t) / MIN));
    // Under a range: how long until it opens (or, once open, until it ends); under a single time: how long until then.
    const away = (to, from = null) => from !== null && from - t > 5 * MIN ? '약 ' + mins(from) + '분 뒤부터' : '약 ' + mins(to) + '분 ' + (from !== null ? '안에 풀려요' : '뒤');
    // Which show(s) a range is for. Several shows ending together: say so instead of naming only the last one.
    const forShows = (show, ending) => {
      if (selectedShow) return `${short(show.title)} ${clock(show.end)} 종료${t < show.end ? ' 예정' : ''}`;
      const group = shows.filter(x => x.end && isBig(x) === isBig(show) && !smallBeforeBig(x, shows) &&
        Math.abs(x.end - show.end) <= 60 * MIN && (x.start ?? 0) <= Math.max(t, show.end));
      return group.length > 1 ? `공연 ${group.length}개 · 마지막 ${clock(show.end)} ${ending ? '종료' : '종료 예정'}`
        : `${short(show.title)} ${clock(show.end)} 종료${t < show.end ? ' 예정' : ''}`;
    };
    const SCHED_TIP = '공연 일정의 종료 시각과 2025년 공연장별 출차 시간으로 계산했어요. 주차장에 남은 차가 보이면 범위를 고쳐요.';
    const pickTip = () => !selectedShow && shows.filter(x => x.end).length > 1 ? ' 내 공연을 고르면 그 공연 기준으로 바꿔요.' : '';
    const scheduled = (r, tone, chip, head, tip) => {
      const small = !isBig(r.show);
      if (r.to - t <= 5 * MIN)
        return result(tone, chip, head, '추천 출발', '지금', '', tip, t, false, { basis: '일정 기준 · ' + forShows(r.show, true) });
      return result(tone, chip, small && head === '공연 끝나고 출차가 몰려요' ? '공연 끝나고 잠깐 붐벼요' : head, '예상 출발 범위',
        clock(Math.max(r.from, t)) + '~' + clock(r.to), '', tip + pickTip(), null, false,
        { basis: '일정 기준 · ' + forShows(r.show, t >= r.show.end), range: [Math.max(r.from, t), r.to], kind: 'sched' });
    };
    // Shows that decide tonight's guidance (a small hall next to a big show is left out).
    const pool = selectedShow ? [selectedShow] : shows.filter(x => !smallBeforeBig(x, shows));
    const scheduleKnown = isReplay ? shows.length > 0 : scheduleDay === dayKey(t);
    const staleParking = (lastOk && t - lastOk > 5 * MIN) || (!lastOk && liveErr);
    if (!isReplay && (d === null || (staleParking && d < SURGE) || (!scheduleKnown && onset === null))) {
      const problem = staleParking || liveErr || schedErr;
      const r = schedRange(pool, t, selectedShow) || (selectedShow?.start > t ? rangeOf(selectedShow) : null);
      if (r && r.to - t > 5 * MIN)
        return scheduled(r, problem ? 'stale' : 'soon', '일정으로 안내', '공연 일정으로 예상한 출발 범위예요',
          '현재 출차 흐름을 확인하기 어려워요. ' + SCHED_TIP);
      return result(problem ? 'stale' : 'wait', problem ? '확인 어려움' : '확인 중',
        problem ? '현재 출차 상태를 확인할 수 없어요' : '출차 상태를 확인하고 있어요', '', '', '',
        problem ? '현장 안내를 먼저 확인해 주세요.' : '최근 주차 흐름과 공연 일정을 확인하고 있어요.');
    }
    const noShowDay = !isReplay && !shows.length && scheduleDay === dayKey(t);
    // Away from any show's exit window there is nothing to wait for: answer from the schedule right away.
    const quiet = d === null && (isReplay ? shows.length > 0 : scheduleDay === dayKey(t)) && nearShow(shows, t) === false;
    if (d === null && !quiet && !selectedShow) {
      const r = schedRange(pool, t, selectedShow);
      if (r) return scheduled(r, 'soon', '일정으로 안내', '공연 끝나고 출차가 몰려요', SCHED_TIP);
    }
    // Only a one-off blip is hidden; a sustained exit (two back-to-back 5-min drops of 60+, or 300+ in 30 min)
    // is guided even without a matching show (unlisted events, shows ending early).
    const sustained = d !== null && ((dropAt(samples, t - 5 * MIN) ?? 0) >= SURGE && d >= SURGE ||
      (sampleAt(samples, t - 30 * MIN) && sampleAt(samples, t - 30 * MIN)[1] - sampleAt(samples, t)?.[1] >= 300));
    const noShowNear = scheduleKnown && nearShow(shows, t) === false;
    if (onset !== null && noShowNear && !sustained)
      return result('calm', '공연 외 출차', '지금 출발하셔도 돼요', '추천 출발', '지금', '',
        '이 시간 앞뒤로 끝나는 공연이 없어요. 공연과 상관없는 잠깐의 출차라 혼잡으로 보지 않아요.', t);
    if (onset !== null) {
      let go = onset + DURATION * MIN;
      const previous = dropAt(samples, t - 2 * MIN);
      const below = previous !== null && previous < SURGE && d < SURGE;
      const settled = below && (d < CALM || (t >= go && d < SURGE * 0.6) || t >= go + 5 * MIN);
      if (d >= SURGE || (!settled && (isReplay || liveGo !== onset))) {
        const crowded = d >= SURGE || t < onset + 15 * MIN;
        if (t >= go - (crowded ? 2 : 0) * MIN) go = t + (crowded ? 5 : 3) * MIN;
        if (crowded && !isReplay) liveGo = null;
        // First estimate is a range: half of 2025 show nights (50/98) eased 30–65 min after the surge began.
        const queue = t >= onset + 15 * MIN ? queueEstimate(samples, shows, onset) : null;
        // Until the queue estimate (15 min in), keep the range shown before the surge instead of switching to a
        // narrower fixed one. 2025 month-by-month: 42/62 nights inside vs 39/62 for 30–65 min (mostly from the width).
        const early = queue ? null : preEstimate(samples, selectedShow ? [selectedShow] : shows, t, activeFloor, selectedShow);
        const useEarly = !queue && early && early.to > t + 10 * MIN;
        const range = queue ? { from: (queue.from - onset) / MIN, to: (queue.to - onset) / MIN, note: queue.note }
          : useEarly ? { from: (early.from - onset) / MIN, to: (early.to - onset) / MIN,
            note: `공연 종료 30분 전 주차장에 남은 차 약 ${comma(Math.round(early.parked / 10) * 10)}대로 낸 범위예요. 출차가 시작되고 15분 뒤 주차 대수 순감소를 반영해요.` }
          : { ...exitRange(shows, onset), note: (noShowNear ? '공연과 상관없는 출차예요. ' : '') +
            '출차 첫 15분의 주차 대수 순감소로 범위를 다시 계산해요.' };
        const kind = queue ? 'flow' : useEarly ? 'parked' : 'onset';
        const basis = (kind === 'flow' ? '실제 출차 기준' : kind === 'parked' ? '남은 차 기준' : '출차 시작 기준') +
          (useEarly ? ' · ' + forShows(early.show, true) : '');
        const from = Math.max(onset + range.from * MIN, t + (crowded ? 5 : 3) * MIN), to = onset + range.to * MIN;
        const ranged = to - from >= 5 * MIN;
        const head = crowded ? (from - t > 30 * MIN ? '이 시간에 출발하세요' : '조금 쉬었다 출발하세요') : '출차 흐름이 잦아들고 있어요';
        if (ranged)
          return result(crowded ? 'jam' : 'easing', crowded ? '혼잡' : '풀리는 중', head, '예상 출발 범위',
            clock(from) + '~' + clock(to), away(to, from),
            (queue ? '' : crowded ? '주차 대수가 빠르게 줄고 있어요. ' : '줄이 풀리고 있어요. ') +
              range.note + (shows.some(x => x.festival) ? ' 축제는 무대별로 끝나 출차가 여러 번 올 수 있어요.' : ''),
            go, true, { range: [from, to], basis, kind, parked: queue?.parked ?? early?.parked ?? null });
        return result(crowded ? 'jam' : 'easing', crowded ? '혼잡' : '풀리는 중', head, '예상 출발 시각', clock(go),
          away(go),
          crowded ? '출차가 평소보다 길게 이어져 출발 시각을 조금씩 늦추고 있어요.' : '줄이 풀리고 있어요. 실제 흐름을 보고 출발 시각을 고쳐요.',
          go, true, { basis: '실제 출차 기준', kind: 'flow' });
      }
      if (!isReplay) liveGo = onset;
      return result('go', '출발 권장', '지금 출발하기 좋아요', '추천 출발', '지금', '', '나가는 차가 줄어 출구 줄이 풀렸어요. 가장 붐비는 시간이 지났어요.', t,
        false, { basis: '실제 출차 기준' });
    }
    // My show hasn't started: answer with when to leave after it, from its schedule.
    if (selectedShow?.start && t < selectedShow.start) {
      const r = rangeOf(selectedShow);
      if (r) return result('show', '공연 전', '공연 끝나고 이 시간에 출발하세요', '예상 출발 범위', clock(r.from) + '~' + clock(r.to), '',
        `${clock(selectedShow.start)} 시작 · ${clock(selectedShow.end)} 종료${selectedShow.endDefault ? ' 추정' : ' 예정'}. ` + SCHED_TIP, null, false,
        { basis: '일정 기준 · ' + forShows(selectedShow, false), range: [r.from, r.to], kind: 'sched' });
      return result('show', '공연 전', '지금은 바로 출발하셔도 돼요', '추천 출발', '지금', '',
        `${clock(selectedShow.start)} 시작이에요. 종료 시각이 공개되지 않아 출차가 몰리기 시작하면 바로 알려 드려요.`, t);
    }
    if (selectedShow && !selectedShow.end)
      return result('calm', selectedShow.festival ? '축제' : '시각 미공개', '지금 출발하셔도 돼요', '추천 출발', '지금', '',
        selectedShow.festival ? '축제는 무대별로 끝나 출차가 여러 번 와요. 출차가 몰리기 시작하면 바로 알려 드려요.'
          : '공연 시각이 공개되지 않아 일정으로 계산할 수 없어요. 출차가 몰리기 시작하면 바로 알려 드려요.', t);
    // My show ended long ago: say so instead of a generic answer.
    if (selectedShow && t > selectedShow.end + (isBig(selectedShow) ? PRE.hold : 40) * MIN)
      return result('calm', '공연 종료', '지금 출발하셔도 돼요', '추천 출발', '지금', '',
        `선택한 공연은 ${clock(selectedShow.end)}에 끝났어요. 지금은 출차가 몰리지 않아요.`, t);
    const ends = selectedShow ? [selectedShow.end] :
      pool.filter(show => show.start && show.start <= t).map(show => show.end).filter(end => end && end < t + 4 * 60 * MIN);
    const end = ends.length ? Math.max(...ends) : null;
    // Turnover: a big-venue show has ended and another show starts within 3 h. Incoming evening cars hide the exits
    // in the net count (2025: 4 of 12 such days never reached the surge level while gates let out 70–100 cars per 5 min).
    // Checked before "show in progress" so the audience of the ended show is not told the other show's end time.
    const turned = (selectedShow ? [selectedShow] : shows).filter(show => show.end && show.end <= t && t <= show.end + 90 * MIN &&
      /KSPO|올림픽홀|핸드볼|티켓링크/.test(show.plc || '') && shows.some(x => x !== show && x.start && x.start > show.end - 60 * MIN && x.start <= show.end + 180 * MIN));
    if (turned.length)
      return scheduled(rangeOf(turned[0]) || { show: turned[0], from: t, to: turned[0].end + 60 * MIN },
        'soon', '공연 교대 시간', '낮 공연 관객이 나가는 중이에요',
        '저녁 공연 차가 들어와 주차장 숫자로는 나가는 차가 잘 안 보여요. 종료 뒤 약 1시간은 출구가 붐빌 수 있어요.');
    const pre = end ? preEstimate(samples, shows, t, activeFloor, selectedShow) : null;
    // A big hall's cars start leaving 40+ min after its end (2025: up to +66 min): keep the range until the surge.
    if (pre && pre.to > t && !smallBeforeBig(pre.show, shows) &&
        (t < pre.show.end || (t <= pre.show.end + PRE.hold * MIN && isBig(pre.show))))
      return result(t < pre.show.end ? 'show' : 'soon', t < pre.show.end ? '공연 중' : '공연 종료 후',
        t < pre.show.end ? (isBig(pre.show) ? '공연 끝나고 출차가 몰려요' : '공연 끝나고 잠깐 붐벼요') : '출차가 몰리기 전이에요',
        '예상 출발 범위', clock(Math.max(pre.from, t)) + '~' + clock(pre.to), '',
        `종료 30분 전 주차장에 남은 차 약 ${comma(Math.round(pre.parked / 10) * 10)}대로 계산했어요. ` +
        '공연이 실제로 언제 끝날지 몰라 범위를 넓게 잡았어요. 2025년 시험에서 10번 중 약 7번 이 범위 안에 풀렸어요. 출차가 시작되면 실제 흐름으로 범위를 좁혀요.' + pickTip(),
        null, false, { basis: '남은 차 기준 · ' + forShows(pre.show, t >= pre.show.end), range: [Math.max(pre.from, t), pre.to], kind: 'parked', parked: pre.parked });
    if (end && t < end) {
      const planned = schedRange(pool, t, selectedShow) || rangeOf((selectedShow ? [selectedShow] : pool).find(show => show.end === end));
      if (planned) return scheduled(planned, 'show', '공연 중', '공연 끝나고 출차가 몰려요', SCHED_TIP);
    }
    // How long after a show's end its exits matter: 2025 peaks came +10 min (우리금융아트홀, half gone by +30) vs +50~75 min (big halls).
    const endedShow = pool.find(show => show.end === end);
    const exitWindow = endedShow && !isBig(endedShow) && !selectedShow ? 40 : 110;
    if (end && t <= end + exitWindow * MIN) {
      // Opened mid-exit: a surge before the screen was on can't be seen, so don't say "now" until 30 min of watching.
      const watched = samples.length ? (t - samples[0][0]) / MIN : 0;
      const parked = activeFloor === null || !samples.length ? null : samples.at(-1)[1] - activeFloor;
      const sr = schedRange(pool, t, selectedShow);
      // A big hall ended but its range can't be computed from the count (just opened, or no count from 30 min before).
      const bigEnded = (selectedShow ? [selectedShow] : pool).find(show => show.end === end && /KSPO|올림픽홀|핸드볼|티켓링크/.test(show.plc || ''));
      if (sr && t >= end && (watched < 30 || (bigEnded && t <= end + PRE.hold * MIN)))
        return scheduled(sr, 'soon', '공연 종료 후', '출차가 몰리기 전이에요',
          (parked !== null && parked >= 300 ? `주차장에 아직 약 ${comma(Math.round(parked / 10) * 10)}대가 남아 있어요. ` : '') +
          '공연 일정의 종료 시각과 2025년 공연장별 출차 시간으로 계산했어요. 출차가 몰리기 시작하면 실제 흐름으로 범위를 고쳐요.');
      return result('calm', '공연 종료 후', '지금 출발하셔도 돼요', '추천 출발', '지금', '',
        '공연이 끝났지만 출차가 몰리지 않았어요. 지금 나가면 막히지 않아요.', t);
    }
    const upcoming = shows.filter(show => show.start && show.start > t && (show.start - t < 6 * 60 * MIN || dayKey(show.start) === dayKey(t)))
      .sort((a, b) => a.start - b.start)[0];
    if (!selectedShow && upcoming) {
      const soon = upcoming.start - t <= 3 * 60 * MIN;
      return result('calm', soon ? '공연 전' : '한산', '지금은 바로 출발하셔도 돼요', '추천 출발', '지금', `다음 공연 ${clock(upcoming.start)} 시작`,
        `오늘 공연은 ${clock(upcoming.start)}부터예요. 지금은 출차가 몰리지 않아요.` +
        (soon ? ' 공연 보러 오신다면 남2문에 주차하세요. 끝나고 15~20분 먼저 빠져요(2025년 공연 밤 98일 중 81일).' : ''), t);
    }
    if (noShowDay)
      return result('calm', '공연 없음', '출차가 몰리지 않아요, 바로 출발하셔도 돼요', '추천 출발', '지금', '',
        d === null ? '오늘 공원 안 공연이 없어 출차가 몰리지 않아요.' : '오늘 등록된 공연이 없고, 나가는 차도 많지 않아요.', t);
    return result('calm', '한산', '출차가 몰리지 않아요, 바로 출발하셔도 돼요', '추천 출발', '지금', '',
      d === null ? '지금은 공연이 끝나는 시간이 아니라 출차가 몰리지 않아요.' : '나가는 차가 많지 않아요.', t);
  }
  function pattern(k) {
    const x = patternStart + k / 5, i = Math.floor(x);
    if (i < 1 || i >= archive.length) return 0;
    const a = Math.max(0, (archive[i - 1] - archive[i]) / 5);
    const b = Math.max(0, (archive[i] - (archive[i + 1] ?? archive[i])) / 5);
    return a + (b - a) * (x - i);
  }
  function predict(series, onset, decision, time) {
    if (onset === null || !['jam', 'easing', 'go'].includes(decision.tone)) return [];
    const recent = series.filter(p => p.r !== null).slice(-8);
    if (!recent.length) return [];
    // Stretch the 2024 curve (eased ~45 min after the surge) so it eases at the middle of the range on screen.
    const stretch = decision.range ? Math.max(0.6, Math.min(2.5, ((decision.range[0] + decision.range[1]) / 2 - onset) / MIN / DURATION)) : 1;
    const shape = minutes => pattern(minutes / stretch);
    const modeled = recent.reduce((sum, p) => sum + shape((p.t - onset) / MIN), 0);
    const observed = recent.reduce((sum, p) => sum + p.r, 0);
    const scale = modeled > 0.5 * recent.length ? Math.max(0.5, Math.min(2, observed / modeled)) : 1;
    const count = Math.ceil(Math.max(30, ((decision.range?.[1] ?? decision.go) - time) / MIN + 6));
    return Array.from({ length: count + 1 }, (_, i) => {
      const base = shape((time - onset) / MIN + i) * scale;
      return { t: time + i * MIN, r: i < 4 ? recent.at(-1).r + (base - recent.at(-1).r) * i / 4 : base };
    });
  }
  function emit() {
    const time = recordLoad ? Date.parse(recordLoad.day + 'T12:00:00+09:00') || Date.now()
      : demo ? source.base + minute * MIN : Date.now();
    const history = demo ? (recordLoad ? [] : archiveSamples(minute)) : liveSamples;
    const samples = continuous(history);
    const day = dayKey(time), shows = demo ? (recordLoad ? [] : source.shows) : relevantShows(liveShows, time);
    const scope = 'olpark_show_selection:' + (demo ? 'replay:' : 'live:') + day;
    if (scope !== selectionScope) {
      selectionScope = scope;
      const continued = shows.some(show => showKey(show) === selectedKey) ? selectedKey : null;
      selectedKey = cached(scope, continued);
    }
    const selectedShow = shows.find(show => showKey(show) === selectedKey) || null;
    const end = samples.at(-1)?.[0], fresh = end && time - end <= 5 * MIN;
    const drop = fresh ? dropAt(samples, end) : null;
    const onset = waveStart(samples.filter(s => time - s[0] <= 90 * MIN && s[0] <= time && dropAt(samples, s[0]) >= SURGE).map(s => s[0]));
    const baseline = drop === null ? null : sampleAt(samples, end - 5 * MIN);
    const observedChange = baseline ? samples.at(-1)[1] - baseline[1] : null;
    const observedMinutes = baseline ? Math.round((end - baseline[0]) / MIN) : null;
    const series = end ? rates(history, demo ? time : end) : [];
    activeFloor = demo ? (source.floor ?? null) : liveFloor;
    const recordDate = recordLoad && /^\d{4}-\d\d-\d\d$/.test(recordLoad.day) ? recordLoad.day.slice(5).replace('-', '/') + ' 기록' : '공연 기록';
    const decision = recordLoad ? {
      tone: recordLoad.failed ? 'stale' : 'wait',
      chip: recordLoad.failed ? '재생 불가' : '불러오는 중',
      head: recordDate + (recordLoad.failed ? '을 불러오지 못했어요' : '을 불러오고 있어요'),
      lab: '', big: '',
      tip: recordLoad.failed ? '연결을 확인한 뒤 이 날짜의 기록을 다시 불러올 수 있어요.' : '',
    } : decide(samples, time, shows, selectedShow, drop, onset);
    latestState = { demo, playing, time, recordLoad, minute: demo && !recordLoad ? minute : null,
      review: demo && !recordLoad ? source.review : null, record: recordLoad ? null : { id: source.id, kind: source.kind, label: source.label,
        first: source.first, last: source.last, steps: source.steps, labels: source.labels }, lastOk: demo ? time : lastOk,
      schedulePending: !demo && scheduleDay !== day && !schedErr, liveErr: !demo && liveErr, schedErr: !demo && schedErr,
      shows, selectedShow, decision, series,
      forecast: predict(series, onset, decision, time), rate: fresh ? series.at(-1)?.r ?? null : null,
      drop, observedChange, observedMinutes, total: demo && source.kind === 'reconstruction' ? null : samples.at(-1)?.[1] ?? null };
    listeners.forEach(fn => fn(latestState));
  }
  function stopPlayer() { clearInterval(player); playing = false; }
  function switchMode(toDemo) {
    stopPlayer();
    generation++;
    polling = loadingShows = false;
    recordLoad = null;
    demo = toDemo;
  }
  function position(value) {
    return Math.max(source.first, Math.min(source.last, Number.isFinite(Number(value)) ? Math.round(Number(value)) : source.start));
  }
  function replay(value, day) {
    switchMode(true);
    if (day === ARCHIVE_SOURCE.id) source = ARCHIVE_SOURCE;
    if (day === undefined || day === ARCHIVE_SOURCE.id) { minute = position(value); emit(); return Promise.resolve(); }
    const token = generation;
    recordLoad = { day, value, failed: false };
    emit();
    return loadRecord(day).catch(() => null).then(rec => {
      if (token !== generation) return;
      if (rec) {
        source = rec;
        recordLoad = null;
        minute = position(value);
      } else recordLoad = { day, value, failed: true };
      emit();
    });
  }
  async function replayLatest(value) {
    switchMode(true);
    const token = generation;
    const index = await loadRecordIndex().catch(() => null);
    const dates = Array.isArray(index?.days) ? index.days.filter(entry => entry?.count >= 30 &&
      /^\d{4}-\d\d-\d\d$/.test(entry.day) && entry.day > RECONSTRUCTED_RECORD).map(entry => entry.day).sort().reverse() : [];
    let record = null;
    for (const day of [...new Set([DEFAULT_RECORD, ...dates, RECONSTRUCTED_RECORD])]) {
      if (token !== generation) return;
      record = await loadRecord(day).catch(() => null);
      if (record) break;
    }
    if (token !== generation) return;
    source = record || ARCHIVE_SOURCE;
    minute = position(value === undefined || record ? value : value - 900);
    emit();
  }
  function seek(value) { if (demo && !recordLoad) { stopPlayer(); minute = position(value); emit(); } }
  function togglePlay() {
    if (!demo || recordLoad) return;
    if (playing) stopPlayer();
    else {
      if (minute >= source.last) minute = source.first;
      playing = true;
      player = setInterval(() => {
        if (++minute >= source.last) stopPlayer();
        emit();
      }, 950);
    }
    emit();
  }
  function refresh() {
    if (recordLoad?.failed) return replay(recordLoad.value, recordLoad.day);
    if (!demo) { poll(); loadShows(); }
  }
  function selectShow(key) {
    if (!latestState || (key !== null && !latestState.shows.some(show => showKey(show) === key))) return;
    selectedKey = key;
    save(selectionScope, key);
    emit();
  }
  // On show nights the recorder publishes the last 30 one-minute counts; seeding them lets a fresh screen decide at once.
  const LIVE_FEED = 'https://api.github.com/repos/chxnhxxx/olpark-exit-clock/contents/live.json?ref=live';
  async function loadLiveFeed() {
    try {
      const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 5000);
      const r = await fetch(LIVE_FEED, { headers: { Accept: 'application/vnd.github.raw' }, cache: 'no-store', signal: ctrl.signal });
      clearTimeout(timer);
      if (!r.ok) return;
      const doc = await r.json(), now = Date.now();
      const feed = (Array.isArray(doc?.samples) ? doc.samples : []).filter(s => Array.isArray(s) && Number.isFinite(s[0]) &&
        Number.isInteger(s[1]) && s[1] >= 0 && s[0] <= now && now - s[0] < 40 * MIN);
      feedAnchors = (Array.isArray(doc?.anchors) ? doc.anchors : []).filter(s => Array.isArray(s) && Number.isFinite(s[0]) &&
        Number.isInteger(s[1]) && s[1] >= 0 && s[0] <= now && now - s[0] < 12 * 60 * MIN);
      if (!feed.length || now - feed.at(-1)[0] > 5 * MIN) { if (feedAnchors.length && !demo) emit(); return; }
      const own = new Set(liveSamples.map(s => Math.round(s[0] / MIN)));
      liveSamples = [...feed.filter(s => !own.has(Math.round(s[0] / MIN))), ...liveSamples].sort((a, b) => a[0] - b[0]);
      if (!demo) emit();
    } catch {}
  }
  function live() { switchMode(false); emit(); refresh(); loadLiveFeed(); }
  // Morning floor (lots empty) saved daily by the recorder; the API count drifts, so use a recent one.
  async function loadFloor() {
    try {
      const doc = await fetchJSON(RECORDS_MAIN + 'floor.json', { timeout: 4000 }).catch(() => fetchJSON('records/floor.json'));
      if (Number.isSafeInteger(doc?.count) && doc.count >= 0 && Date.now() - Date.parse(doc.day + 'T00:00:00+09:00') < 4 * 24 * 3600000)
        liveFloor = doc.count;
    } catch {}
  }
  function start() {
    if (started) return;
    started = true;
    let q = new URLSearchParams(location.search);
    // Short replay link for print: ?r=1128-2050 (or 20261128-2050) = ?demo=1&record=2026-11-28&at=20:50
    const short = /^(\d{4})?(\d\d)(\d\d)(?:-(\d\d)(\d\d))?$/.exec(q.get('r') || '');
    if (short) {
      const kst = new Date(Date.now() + 9 * 60 * MIN);
      let year = short[1] ? Number(short[1]) : kst.getUTCFullYear();
      if (!short[1] && `${year}-${short[2]}-${short[3]}` > kst.toISOString().slice(0, 10)) year -= 1;
      q = new URLSearchParams({ demo: '1', record: `${year}-${short[2]}-${short[3]}`, ...(short[4] ? { at: `${short[4]}:${short[5]}` } : {}) });
      try { history.replaceState(null, '', location.pathname + '?' + q); } catch {}
    }
    if (q.has('demo')) {
      const at = /^(\d{1,2}):([0-5]\d)$/.exec(q.get('at') || '');
      const day = q.get('record');
      const value = at ? Number(at[1]) * 60 + Number(at[2]) : undefined;
      if (day) replay(value !== undefined && day === ARCHIVE_SOURCE.id ? value - 900 : value, day);
      else replayLatest(value);
    } else live();
    loadFloor();
    setInterval(() => {
      if (demo) return;
      poll();
      if (scheduleDay !== dayKey(Date.now()) || Date.now() - lastScheduleTry >= 30 * MIN) loadShows();
    }, MIN);
    setInterval(() => { if (!demo) emit(); }, 15000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && !demo) refresh(); });
    window.addEventListener('online', refresh);
  }
  function subscribe(fn) {
    listeners.add(fn);
    if (latestState) fn(latestState);
    return () => listeners.delete(fn);
  }
  window.exitClock = { nightLog, nightForecast, subscribe, start, live, replay, replayLatest, seek, togglePlay, refresh, selectShow, showKey, showsForDay, loadRecordIndex };
})();
