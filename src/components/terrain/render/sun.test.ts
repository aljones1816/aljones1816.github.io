/**
 * Sun and moon positions against known values. Run: npm test (node --test, native TS).
 *
 * Reference instants (UTC) are from the U.S. Naval Observatory's "Earth's Seasons and Apsides"
 * table for 2026 and NASA's eclipse catalogue (Espenak, eclipse.gsfc.nasa.gov):
 *   March equinox      2026-03-20 14:46   June solstice  2026-06-21 08:24
 *   December solstice  2026-12-21 20:50
 *   Total lunar eclipse (full moon, Moon opposite the Sun)    2026-03-03 11:33 greatest
 *   Annular solar eclipse (new moon, Moon in front of the Sun) 2026-02-17 12:12 greatest
 * Obliquity of the ecliptic in 2026: 23.436° (IAU 2006 precession, as in the Astronomical
 * Almanac). At a solstice the Sun's declination is ±obliquity; at the equinox it is 0, so the
 * noon altitude at latitude φ is 90° − φ ± 23.436° (equinox: 90° − φ), plus refraction.
 * The rising azimuth follows from cos A = (sin δ − sin h₀ sin φ) / (cos h₀ cos φ) with the
 * apparent horizon at true altitude h₀ = −0.57° (Meeus, Astronomical Algorithms, ch. 13, 15).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { dayWindow, localClock, moonPosition, refraction, skyAt, skyCaption, skyPhrase, sunPosition } from "./sun.ts";

const OBLIQUITY = 23.436;
const near = (got: number, want: number, tol: number, what: string) =>
  assert.ok(Math.abs(got - want) <= tol, `${what}: got ${got.toFixed(3)}, want ${want.toFixed(3)} ± ${tol}`);

/** Highest apparent solar altitude over a UTC day, by minute. */
function noonAltitude(day: string, lat: number, lon: number): number {
  const t0 = Date.parse(`${day}T00:00:00Z`);
  let best = -90;
  for (let m = 0; m < 1440; m++) best = Math.max(best, sunPosition(new Date(t0 + m * 60000), lat, lon).altitude);
  return best;
}

test("solar noon altitude at the 2026 June solstice, 30°N and 44°N", () => {
  near(noonAltitude("2026-06-21", 30.4, -98), 90 - 30.4 + OBLIQUITY + refraction(83), 0.1, "30.4°N");
  near(noonAltitude("2026-06-21", 44.3, -68.3), 90 - 44.3 + OBLIQUITY + refraction(69.1), 0.1, "44.3°N");
});

test("solar noon altitude at the 2026 December solstice, 30°N and 44°N", () => {
  near(noonAltitude("2026-12-21", 30.4, -98), 90 - 30.4 - OBLIQUITY + refraction(36.2), 0.1, "30.4°N");
  near(noonAltitude("2026-12-21", 44.3, -68.3), 90 - 44.3 - OBLIQUITY + refraction(22.3), 0.1, "44.3°N");
});

test("solar noon altitude at the 2026 March equinox", () => {
  // Longitude where local noon falls on the equinox instant, so declination ≈ 0.
  near(noonAltitude("2026-03-20", 30, -43.5), 60 + refraction(60), 0.12, "30°N");
  near(noonAltitude("2026-03-20", 44, -43.5), 46 + refraction(46), 0.12, "44°N");
});

test("sunrise azimuth at 44°N on the June solstice", () => {
  const lat = 44.3, lon = -68.3, h0 = -0.57;
  const d = (v: number) => (v * Math.PI) / 180;
  const want = (Math.acos((Math.sin(d(OBLIQUITY)) - Math.sin(d(h0)) * Math.sin(d(lat))) / (Math.cos(d(h0)) * Math.cos(d(lat)))) * 180) / Math.PI;
  // First minute of 2026-06-21 (UTC) with the Sun's centre at or above the apparent horizon.
  const t0 = Date.parse("2026-06-21T06:00:00Z");
  let rise = sunPosition(new Date(t0), lat, lon);
  for (let m = 0; m < 600 && rise.altitude < 0; m++) rise = sunPosition(new Date(t0 + m * 60000), lat, lon);
  near(rise.azimuth, want, 0.3, "rising azimuth"); // ≈ 55.8°: north of east, as in midsummer
  assert.ok(rise.azimuth < 90);
});

test("azimuth convention: due south at local solar noon in the northern hemisphere", () => {
  const t0 = Date.parse("2026-12-21T00:00:00Z");
  let best = { altitude: -90, azimuth: 0 };
  for (let m = 0; m < 1440; m++) {
    const p = sunPosition(new Date(t0 + m * 60000), 44, -70);
    if (p.altitude > best.altitude) best = p;
  }
  near(best.azimuth, 180, 0.3, "noon azimuth");
});

/** Angle between two sky directions (degrees). */
function separation(a: { azimuth: number; altitude: number }, b: { azimuth: number; altitude: number }): number {
  const d = (v: number) => (v * Math.PI) / 180;
  const c = Math.sin(d(a.altitude)) * Math.sin(d(b.altitude)) + Math.cos(d(a.altitude)) * Math.cos(d(b.altitude)) * Math.cos(d(a.azimuth - b.azimuth));
  return (Math.acos(Math.min(1, Math.max(-1, c))) * 180) / Math.PI;
}

test("full moon at the 2026-03-03 total lunar eclipse: fully lit, opposite the Sun", () => {
  const t = new Date("2026-03-03T11:33:00Z");
  // Hawaii saw the eclipse high in the sky.
  const m = moonPosition(t, 21.3, -157.9);
  const s = sunPosition(t, 21.3, -157.9);
  assert.ok(m.fraction > 0.995, `fraction ${m.fraction}`);
  const antiSun = { azimuth: (s.azimuth + 180) % 360, altitude: -s.altitude };
  near(separation(m, antiSun), 0, 1.5, "moon from the anti-sun point"); // parallax ≤ ~1°
});

test("new moon at the 2026-02-17 annular eclipse: dark, in front of the Sun", () => {
  const t = new Date("2026-02-17T12:12:00Z");
  // Geocentric conjunction; seen from a point with the Sun high, parallax is small.
  const m = moonPosition(t, -12, 0);
  const s = sunPosition(t, -12, 0);
  assert.ok(m.fraction < 0.005, `fraction ${m.fraction}`);
  near(separation(m, s), 0, 1.5, "moon from the sun");
});

test("civil twilight crossfade and captions", () => {
  // Lake Travis, 2026-12-15: midday, and three hours after sunset.
  const lat = 30.42, lon = -97.95;
  const day = skyAt(new Date("2026-12-15T18:30:00Z"), lat, lon);
  assert.equal(day.night, 0);
  assert.match(skyCaption(day, "America/Chicago"), /^SUN 1\d\d° · 3\d° — 12:30 LOCAL$/);
  const night = skyAt(new Date("2026-12-16T02:30:00Z"), lat, lon);
  assert.equal(night.night, 1);
  assert.match(skyCaption(night, "America/Chicago"), /^(MOON \d{3}° · \d+° · \d+%|NIGHT · MOON BELOW HORIZON) — 20:30 LOCAL$/);
});

test("local clock across the 2026 DST changes", () => {
  // Spring forward (8 Mar) and fall back (1 Nov) at 02:00 local in each study zone.
  const cases: [string, string, string][] = [
    ["America/Chicago", "2026-03-08T07:59:00Z", "01:59"],
    ["America/Chicago", "2026-03-08T08:00:00Z", "03:00"],
    ["America/Chicago", "2026-11-01T06:59:00Z", "01:59"],
    ["America/Chicago", "2026-11-01T07:00:00Z", "01:00"],
    ["America/New_York", "2026-03-08T07:00:00Z", "03:00"],
    ["America/New_York", "2026-11-01T06:00:00Z", "01:00"],
    ["America/Los_Angeles", "2026-03-08T09:59:00Z", "01:59"],
    ["America/Los_Angeles", "2026-03-08T10:00:00Z", "03:00"],
    ["America/Los_Angeles", "2026-11-01T09:00:00Z", "01:00"],
  ];
  for (const [tz, iso, want] of cases) assert.equal(localClock(new Date(iso), tz), want, `${tz} ${iso}`);
});

test("sky phrase for assistive technology", () => {
  const lat = 30.42, lon = -97.95;
  assert.match(skyPhrase(skyAt(new Date("2026-12-15T18:30:00Z"), lat, lon), "12:30"), /^Lit by the sun, 3\d degrees above the horizon in the south, at 12:30 local time\.$/);
  assert.match(skyPhrase(skyAt(new Date("2026-12-15T23:50:00Z"), lat, lon), "17:50"), /^Twilight: the sun is \d degrees? below the horizon in the southwest, at 17:50 local time\.$/);
  assert.match(skyPhrase(skyAt(new Date("2026-12-16T05:00:00Z"), lat, lon), "23:00"), /^Night, (lit by the moon, \d+% illuminated, \d+ degrees? above the horizon in the \w+|with the moon below the horizon), at 23:00 local time\.$/);
});

test("dayWindow: civil dawn and dusk bracket solar noon, and the nearest solar day is chosen", () => {
  // Mount Desert Island, 2026-12-15. Civil twilight (USNO): begins ≈ 06:32, ends ≈ 16:31 EST.
  const [lat, lon] = [44.35, -68.25];
  const w = dayWindow(new Date("2026-12-15T17:00:00Z"), lat, lon)!;
  assert.ok(w, "a window");
  near(sunPosition(new Date(w.dawn), lat, lon).altitude, -6, 0.01, "altitude at dawn");
  near(sunPosition(new Date(w.dusk), lat, lon).altitude, -6, 0.01, "altitude at dusk");
  near((w.dawn - Date.parse("2026-12-15T11:32:00Z")) / 60000, 0, 4, "dawn (min from 06:32 EST)");
  near((w.dusk - Date.parse("2026-12-15T21:31:00Z")) / 60000, 0, 4, "dusk (min from 16:31 EST)");
  assert.ok(w.dawn < w.noon && w.noon < w.dusk);
  near(w.peak, 90 - lat - 23.25, 0.6, "noon altitude");
  // 22:00 local: still the day just ended; 02:00 local: the coming one.
  const eve = dayWindow(new Date("2026-12-16T03:00:00Z"), lat, lon)!;
  const pre = dayWindow(new Date("2026-12-16T07:00:00Z"), lat, lon)!;
  near((eve.noon - w.noon) / 60000, 0, 2, "evening → same day");
  near((pre.noon - w.noon) / 3600000, 24, 0.1, "after solar midnight → next day");
});
