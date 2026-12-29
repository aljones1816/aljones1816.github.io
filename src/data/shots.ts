/**
 * Project screenshots: pictures of the projects themselves, in public/shots/ as
 * <name>-<width>.webp. scripts/shots.cjs captures them from the live products and writes the
 * files; this lists what is there. `width`/`height` are the picture's size in CSS pixels as
 * captured, and `alt` says what is on screen, so check it after a new capture.
 */
export interface ShotInfo {
  width: number;
  height: number;
  widths: number[];
  alt: string;
}

export const shots = {
  "around-here-home": {
    width: 1440,
    height: 736,
    widths: [960, 1440, 2400],
    alt: "The Around Here homepage: a search box under the heading “What do you feel like doing?”, and below it the day’s picks, led by one event beside a map of where it is.",
  },
  "around-here-search": {
    width: 1440,
    height: 820,
    widths: [960, 1440, 2400],
    alt: "Around Here search results for “things to do with an infant”: baby storytimes and lapsits at local libraries, listed beside a map with a numbered pin for each place.",
  },
  "around-here-day": {
    width: 1440,
    height: 820,
    widths: [960, 1440, 2400],
    alt: "Around Here’s list of everything on one day: a strip of the week with a count for each day, the day’s events in order by time, and a map of where they are.",
  },
  "around-here-places": {
    width: 1440,
    height: 820,
    widths: [960, 1440, 2400],
    alt: "Around Here’s Places page: a grid of small maps, one for each town, with the number of places that have something on.",
  },
  "around-here-map-far": {
    width: 412,
    height: 469,
    widths: [412, 824],
    alt: "The Around Here map of Greater Portland. One pin over Portland is marked 12; smaller counts sit over the towns around it.",
  },
  "around-here-map-near": {
    width: 412,
    height: 469,
    widths: [412, 824],
    alt: "The same map zoomed in on Portland. The pin marked 12 has become several pins with smaller counts, spread across the city and the islands.",
  },
  "around-here-organizers": {
    width: 860,
    height: 780,
    widths: [600, 860, 1720],
    alt: "Around Here’s Local organizers page: “We use these organizers’ public calendars, and every listing links to their site”, above a list of libraries, bookshops, land trusts and venues with the number of events from each.",
  },
  "around-here-mobile": {
    width: 390,
    height: 844,
    widths: [390, 780, 1170],
    alt: "Around Here on a phone: the search box, the day’s picks and the first event with its map.",
  },
  "sojourness-home": {
    width: 1440,
    height: 615,
    widths: [960, 1440, 2400],
    alt: "The Sojourness home page: the headline “Go Solo. Together.”, the line “Curated Active Group Travel for Women” and a button, “Find your adventure”, over a photograph of walkers on a hillside.",
  },
  "sojourness-trip": {
    width: 1440,
    height: 900,
    widths: [720, 1440, 2160],
    alt: "A trip on the Sojourness site, Cotswold Wander: its name beside a photograph, then where it goes, how long it is and how strenuous, next to its dates and price.",
  },
  "sojourness-itinerary": {
    width: 520,
    height: 1000,
    widths: [390, 520, 1040],
    alt: "The same trip’s itinerary on a narrow screen, “Your Journey, Day by Day”: the first day open, with its description and a photograph, and the next days closed.",
  },
  "simpletemp-home": {
    width: 1200,
    height: 664,
    widths: [800, 1200, 2400],
    alt: "The simpleTemp front page: the heading “Global warming, from raw thermometer readings alone”, a paragraph on what the site does, and three numbers: raw readings +1.46 °C, adjusted readings +1.29 °C, the difference −0.17 °C.",
  },
  "simpletemp-series": {
    width: 1160,
    height: 667,
    widths: [580, 1160, 2320],
    alt: "simpleTemp’s chart “Temperature, raw and adjusted”: two lines from 1900 to 2025, one for raw readings and one for adjusted, both rising by more than a degree. The raw line runs lower before 1940.",
  },
  "simpletemp-map": {
    width: 1160,
    height: 892,
    widths: [580, 1160, 2320],
    alt: "simpleTemp’s map “Where it has warmed”, for 2025: the world in 5° boxes, nearly all of them red, warmer than their own 1961–1990 average, and darkest across northern Asia. Boxes with no readings are empty.",
  },
  "simpletemp-lesson": {
    width: 776,
    height: 762,
    widths: [388, 776, 1552],
    alt: "A worked example from simpleTemp’s “How it works”, headed “A few stations can’t give the temperature, but they can give the change”: an invented region of 48 squares, each about a degree warmer than usual, with eight stations ringed in the south. Their temperatures average 7.3 °C too high; their anomalies, 0.15 °C too low.",
  },
  "simpletemp-mobile": {
    width: 390,
    height: 844,
    widths: [390, 780, 1170],
    alt: "simpleTemp on a phone: the chart “Temperature, raw and adjusted”, with its raw and adjusted lines from 1900 to 2025.",
  },
} satisfies Record<string, ShotInfo>;

export type ShotName = keyof typeof shots;

/**
 * The pictures that stand for a project on the homepage and wherever it is shown briefly:
 * `lead` is the main one, `detail` a smaller one laid over its corner. A project without an
 * entry is shown in words alone.
 */
export const exhibits: Record<string, { lead: ShotName; detail?: ShotName }> = {
  "around-here": { lead: "around-here-home", detail: "around-here-mobile" },
  sojourness: { lead: "sojourness-home" },
  simpletemp: { lead: "simpletemp-home", detail: "simpletemp-mobile" },
};
