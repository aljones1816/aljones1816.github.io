/**
 * Where the sun and moon are in the sky over a study, right now. Hand-written, no dependencies.
 *
 * Sun: the NOAA solar-position algorithm (the NOAA Solar Calculator spreadsheet, after Meeus,
 * "Astronomical Algorithms" ch. 25), with NOAA's atmospheric refraction correction. About
 * 0.01° in declination and well under 0.1° in position for 1950–2050.
 *
 * Moon: a low-precision lunar ephemeris (the principal periodic terms of Meeus ch. 47: six in
 * longitude, four in latitude, three in distance), corrected for parallax and refraction. About
 * 0.3° in position, ample for the direction of moonlight on a plate. Phase is the illuminated
 * fraction from the Sun–Moon elongation (Meeus ch. 48).
 *
 * Azimuth is degrees clockwise from true north; altitude is degrees above the horizon, as a
 * person standing there would see it (refraction included). Everything is pure, so the
 * build, the tests and the browser all agree.
 */

const RAD = Math.PI / 180;
const sin = (d: number) => Math.sin(d * RAD);
const cos = (d: number) => Math.cos(d * RAD);
const tan = (d: number) => Math.tan(d * RAD);
const deg = (r: number) => r / RAD;
const norm = (d: number) => ((d % 360) + 360) % 360;

export interface SkyPosition {
  /** Degrees clockwise from true north, 0–360. */
  azimuth: number;
  /** Degrees above the horizon, refraction included (negative below it). */
  altitude: number;
}

export interface MoonPosition extends SkyPosition {
  /** Illuminated fraction of the disc, 0 (new) – 1 (full). */
  fraction: number;
}

const julianDay = (t: Date) => t.getTime() / 86400000 + 2440587.5;

/** NOAA's refraction correction (degrees) for a true altitude (degrees). */
export function refraction(alt: number): number {
  if (alt > 85) return 0;
  const t = tan(alt);
  let r: number;
  if (alt > 5) r = 58.1 / t - 0.07 / t ** 3 + 0.000086 / t ** 5;
  else if (alt > -0.575) r = 1735 + alt * (-518.2 + alt * (103.4 + alt * (-12.79 + alt * 0.711)));
  else r = -20.772 / t;
  return r / 3600;
}

/** Horizontal coordinates from hour angle and declination (degrees) at latitude lat. */
function horizontal(lat: number, hourAngle: number, decl: number): { azimuth: number; altitude: number } {
  const altitude = deg(Math.asin(sin(lat) * sin(decl) + cos(lat) * cos(decl) * cos(hourAngle)));
  const azimuth = norm(180 + deg(Math.atan2(sin(hourAngle), cos(hourAngle) * sin(lat) - tan(decl) * cos(lat))));
  return { azimuth, altitude };
}

/** Apparent solar coordinates (NOAA): declination, right ascension and equation of time. */
function solarCoordinates(jd: number) {
  const T = (jd - 2451545) / 36525;
  const L0 = norm(280.46646 + T * (36000.76983 + T * 0.0003032));
  const M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
  const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  const C = sin(M) * (1.914602 - T * (0.004817 + 0.000014 * T)) + sin(2 * M) * (0.019993 - 0.000101 * T) + sin(3 * M) * 0.000289;
  const omega = 125.04 - 1934.136 * T;
  const lambda = L0 + C - 0.00569 - 0.00478 * sin(omega);
  const eps0 = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60;
  const eps = eps0 + 0.00256 * cos(omega);
  const decl = deg(Math.asin(sin(eps) * sin(lambda)));
  const ra = norm(deg(Math.atan2(cos(eps) * sin(lambda), cos(lambda))));
  const y = tan(eps / 2) ** 2;
  const eot =
    4 *
    deg(y * sin(2 * L0) - 2 * e * sin(M) + 4 * e * y * sin(M) * cos(2 * L0) - 0.5 * y * y * sin(4 * L0) - 1.25 * e * e * sin(2 * M));
  return { decl, ra, eot, eps };
}

/** The sun's apparent position seen from (lat, lon) at instant t. lon is east-positive. */
export function sunPosition(t: Date, lat: number, lon: number): SkyPosition {
  const jd = julianDay(t);
  const { decl, eot } = solarCoordinates(jd);
  const utcMinutes = (((jd + 0.5) % 1) + 1) % 1 * 1440;
  const tst = (((utcMinutes + eot + 4 * lon) % 1440) + 1440) % 1440;
  const hourAngle = tst / 4 < 0 ? tst / 4 + 180 : tst / 4 - 180;
  const h = horizontal(lat, hourAngle, decl);
  return { azimuth: h.azimuth, altitude: h.altitude + refraction(h.altitude) };
}

/** Greenwich mean sidereal time, degrees (Meeus 12.4). */
function gmst(jd: number): number {
  const T = (jd - 2451545) / 36525;
  return norm(280.46061837 + 360.98564736629 * (jd - 2451545) + T * T * (0.000387933 - T / 38710000));
}

/** Geocentric lunar coordinates: principal terms of Meeus ch. 47. */
function lunarCoordinates(jd: number) {
  const T = (jd - 2451545) / 36525;
  const Lp = norm(218.3164477 + 481267.88123421 * T); // mean longitude
  const D = norm(297.8501921 + 445267.1114034 * T); // mean elongation
  const M = norm(357.5291092 + 35999.0502909 * T); // sun's mean anomaly
  const Mp = norm(134.9633964 + 477198.8675055 * T); // moon's mean anomaly
  const F = norm(93.272095 + 483202.0175233 * T); // argument of latitude
  const lon =
    Lp +
    6.288774 * sin(Mp) +
    1.274027 * sin(2 * D - Mp) +
    0.658314 * sin(2 * D) +
    0.213618 * sin(2 * Mp) -
    0.185116 * sin(M) -
    0.114332 * sin(2 * F);
  const lat = 5.128122 * sin(F) + 0.280602 * sin(Mp + F) + 0.277693 * sin(Mp - F) + 0.173237 * sin(2 * D - F);
  const dist = 385000.56 - 20905.355 * cos(Mp) - 3699.111 * cos(2 * D - Mp) - 2955.968 * cos(2 * D); // km
  const eps = 23.4392911 - 0.0130042 * T;
  const ra = norm(deg(Math.atan2(sin(lon) * cos(eps) - tan(lat) * sin(eps), cos(lon))));
  const decl = deg(Math.asin(sin(lat) * cos(eps) + cos(lat) * sin(eps) * sin(lon)));
  return { ra, decl, dist };
}

/** The moon's apparent position and phase seen from (lat, lon) at instant t. */
export function moonPosition(t: Date, lat: number, lon: number): MoonPosition {
  const jd = julianDay(t);
  const m = lunarCoordinates(jd);
  const h = horizontal(lat, gmst(jd) + lon - m.ra, m.decl);
  const parallax = deg(Math.asin(6378.14 / m.dist)) * cos(h.altitude); // topocentric correction
  const alt = h.altitude - parallax;

  const s = solarCoordinates(jd);
  const cosPsi = sin(s.decl) * sin(m.decl) + cos(s.decl) * cos(m.decl) * cos(s.ra - m.ra);
  const psi = Math.acos(Math.min(1, Math.max(-1, cosPsi)));
  const R = 149598000; // km, mean Earth–Sun distance (the phase is insensitive to it)
  const i = Math.atan2(R * Math.sin(psi), m.dist - R * Math.cos(psi));
  return { azimuth: h.azimuth, altitude: alt + refraction(alt), fraction: (1 + Math.cos(i)) / 2 };
}

// ── Light over a plate ────────────────────────────────────────────────────

/** Sun altitudes bounding civil twilight: above `DAY` the plate is the day print; below
 * `NIGHT` it is the night plate; in between it crossfades. */
export const DAY_ALT = 0;
export const NIGHT_ALT = -6;

export interface Sky {
  at: Date;
  sun: SkyPosition;
  moon: MoonPosition;
  /** 0 = full day plate … 1 = full night plate (civil twilight crossfade, smoothstep). */
  night: number;
}

export function skyAt(at: Date, lat: number, lon: number): Sky {
  const sun = sunPosition(at, lat, lon);
  const moon = moonPosition(at, lat, lon);
  const x = Math.min(1, Math.max(0, (DAY_ALT - sun.altitude) / (DAY_ALT - NIGHT_ALT)));
  return { at, sun, moon, night: x * x * (3 - 2 * x) };
}

/** Caption line, e.g. "14:07 there, sun 32° high in the southwest" by day; the sun's depth below
 * the horizon through civil twilight; at night the moon ("02:14 there, moon 41° high in the
 * southeast") or that it is down. `timeZone` is the place's IANA zone. */
const clocks = new Map<string, Intl.DateTimeFormat>();

/** "HH:MM" at an instant in an IANA time zone. One formatter per zone: the first costs the
 * browser's time-zone data load (~45 ms on a throttled phone), later ones are reused. */
export function localClock(at: Date, timeZone: string): string {
  let clock = clocks.get(timeZone);
  if (!clock) clocks.set(timeZone, (clock = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })));
  return clock.format(at);
}

export function skyCaption(sky: Sky, timeZone: string): string {
  return skyCaptionAt(sky, localClock(sky.at, timeZone));
}

/** The caption for a sky, with its local time already formatted. */
export function skyCaptionAt(sky: Sky, time: string): string {
  const deg = (v: number) => `${Math.abs(Math.round(v))}°`;
  const { sun, moon } = sky;
  if (sun.altitude >= 0) return `${time} there, sun ${deg(sun.altitude)} high in the ${toward(sun.azimuth)}`;
  if (sun.altitude > NIGHT_ALT) return `${time} there, sun ${deg(sun.altitude)} below the horizon`;
  if (moon.altitude > 0) return `${time} there, moon ${deg(moon.altitude)} high in the ${toward(moon.azimuth)}`;
  return `${time} there, moon below the horizon`;
}

const COMPASS = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];
const toward = (az: number) => COMPASS[Math.round((((az % 360) + 360) % 360) / 45) % 8];

/** The caption's sky in words, for assistive technology (the visible line is shorter). */
export function skyPhrase(sky: Sky, time: string): string {
  const deg = (v: number) => `${Math.abs(Math.round(v))} degree${Math.abs(Math.round(v)) === 1 ? "" : "s"}`;
  const at = `${time} local time`;
  const { sun, moon } = sky;
  if (sun.altitude >= 0) return `Lit by the sun, ${deg(sun.altitude)} above the horizon in the ${toward(sun.azimuth)}, at ${at}.`;
  if (sun.altitude > NIGHT_ALT) return `Twilight: the sun is ${deg(sun.altitude)} below the horizon in the ${toward(sun.azimuth)}, at ${at}.`;
  if (moon.altitude > 0)
    return `Night, lit by the moon, ${Math.round(moon.fraction * 100)}% illuminated, ${deg(moon.altitude)} above the horizon in the ${toward(moon.azimuth)}, at ${at}.`;
  return `Night, with the moon below the horizon, at ${at}.`;
}

// ── The day's sky, for the sun slider ─────────────────────────────────────

export interface DayWindow {
  /** Civil dawn and dusk (sun at NIGHT_ALT), ms since epoch: the span the slider covers. */
  dawn: number;
  dusk: number;
  /** Solar noon (highest sun) and the sun's altitude then. */
  noon: number;
  peak: number;
}

const MIN = 60_000;

/** The solar day nearest `at` over (lat, lon): the solar noon within twelve hours of it, and the
 * civil dawn and dusk either side. In the evening that is the day just ending, after solar
 * midnight the coming one. Null where the sun never reaches NIGHT_ALT (or never sets below it)
 * that day: not the case anywhere the studies are, but the slider must not assume it. */
export function dayWindow(at: Date, lat: number, lon: number): DayWindow | null {
  const alt = (t: number) => sunPosition(new Date(t), lat, lon).altitude;
  const t0 = at.getTime();
  // Highest sun within ±12 h, by 10-minute steps, then refined to the minute.
  let noon = t0;
  let peak = -90;
  for (let t = t0 - 720 * MIN; t <= t0 + 720 * MIN; t += 10 * MIN) {
    const a = alt(t);
    if (a > peak) [noon, peak] = [t, a];
  }
  for (let t = noon - 10 * MIN; t <= noon + 10 * MIN; t += MIN) {
    const a = alt(t);
    if (a > peak) [noon, peak] = [t, a];
  }
  if (peak <= NIGHT_ALT) return null;
  /** The NIGHT_ALT crossing walking from noon in direction `dir`, to the second. */
  const crossing = (dir: 1 | -1): number | null => {
    let a = noon;
    for (let k = 1; k <= 72; k++) {
      const b = noon + dir * k * 10 * MIN;
      if (alt(b) <= NIGHT_ALT) {
        let [hi, lo] = [a, b]; // hi above NIGHT_ALT, lo below
        for (let i = 0; i < 20; i++) {
          const m = (hi + lo) / 2;
          if (alt(m) > NIGHT_ALT) hi = m;
          else lo = m;
        }
        return Math.round((hi + lo) / 2);
      }
      a = b;
    }
    return null;
  };
  const dawn = crossing(-1);
  const dusk = crossing(1);
  if (dawn === null || dusk === null) return null;
  return { dawn, dusk, noon, peak };
}
