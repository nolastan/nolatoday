import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  SOURCES,
  buildFeatures,
  checkFeature,
  fromOpenData,
  fromRoutewise,
  mapParade,
  mergeWithPrevious,
  nameKey,
  paradeOrgs,
  mardiGras,
  expectedNext,
  mardiGrasDay,
  startStreet,
  loadWebsites,
  loadPhotos,
  loadAnnounced,
  parseClock,
  wallClockFromEpoch,
} from '../scripts/lib/parades.js';
import { fromPermit, organizerSlug, parseHeadline, parseProse, parseRoute, permitVerdict, routeText, traceRouteText } from '../scripts/lib/permits.js';
import { buildNetwork, resolveStreet, trace } from '../scripts/lib/route-trace.js';
import { paradePage, paradesPage, routeSvg, paradeMapUrl } from '../src/templates/parade.js';

// Fixtures are rows the City of New Orleans published (trimmed), plus three made-up
// permit rows (TEST-…) for the cases that must be refused. Nothing here comes from
// a third-party site, and no private event from the real feed is stored.
const fixture = (name) => JSON.parse(fs.readFileSync(fileURLToPath(new URL(`./fixtures/parades/${name}`, import.meta.url)), 'utf8'));
const openData = fixture('open-data.geojson').features;
const routewise = fixture('routewise.geojson').features;
const permits = fixture('permits.json');
const net = buildNetwork(fixture('centerlines-french-quarter.geojson').features);
const permit = (start) => permits.find((r) => r.descr.startsWith(start));

const sources = {
  open_data: { retrieved_at: '2026-11-12T07:00:00.000Z', last_modified: '2026-02-06T12:19:24.000Z' },
  routewise: { retrieved_at: '2026-11-12T07:00:00.000Z', last_modified: '2026-02-09T19:36:10.695Z' },
  permits: { retrieved_at: '2026-11-12T07:00:00.000Z', last_modified: '2026-11-12T05:58:22.000Z' },
};
const krewes = [
  { slug: 'muses', name: 'Krewe of Muses', match: ['Muses'], category: 'mardi_gras' },
  { slug: 'tucks', name: 'Krewe of Tucks', match: ['Tucks'], category: 'mardi_gras' },
  { slug: 'thoth', name: 'Krewe of Thoth', match: ['Thoth'], category: 'mardi_gras' },
];

function build() {
  const records = [];
  for (const f of openData) records.push(fromOpenData(f).record);
  for (const f of routewise) {
    const { record } = fromRoutewise(f);
    if (record) records.push(record);
  }
  for (const row of permits) {
    const { record } = fromPermit(row);
    if (!record) continue;
    if (record.route_text) {
      const traced = traceRouteText(net, record.route_text, record.start_address);
      record.geometry = traced.line ? { type: 'LineString', coordinates: traced.line } : null;
      record.route_notes = traced.notes;
      record.route_problem = traced.line ? null : traced.problems.join('; ');
    }
    records.push(record);
  }
  return buildFeatures(records, { krewes, sources });
}

test('names and times: loose matching, clock parsing, wall-clock epochs', () => {
  assert.equal(nameKey('Krewe of Oshun'), nameKey('OSHUN'));
  assert.equal(nameKey("Krewe d'Etat"), nameKey("D'etat"));
  assert.deepEqual(parseClock('5:00pm'), { hour: 17, minute: 0 });
  assert.deepEqual(parseClock('11:45 AM'), { hour: 11, minute: 45 });
  assert.equal(parseClock('noonish'), null);
  // The city stores New Orleans wall-clock time as if it were UTC.
  assert.equal(wallClockFromEpoch(Date.UTC(2026, 1, 12, 18, 0)).toISO({ suppressMilliseconds: true }), '2026-02-12T18:00:00-06:00');
});

test('Carnival sources merge into one feature per krewe, and say where each field came from', () => {
  const { features, conflicts } = build();
  const muses = features.find((f) => f.id === 'muses-2026');
  assert.equal(muses.properties.krewe, 'Krewe of Muses');
  assert.equal(muses.properties.name, 'Muses');
  assert.equal(muses.properties.category, 'mardi_gras');
  assert.equal(muses.properties.jurisdiction, 'orleans_parish');
  // The route is the open data portal's; the time is Routewise's, because it was edited later.
  assert.deepEqual(muses.properties.field_sources, { geometry: 'open_data', schedule: 'routewise', route_description: 'open_data', amenities: 'routewise' });
  assert.equal(muses.properties.start_time, '2026-02-12T18:00:00-06:00');
  assert.ok(conflicts.some((c) => c.startsWith('muses-2026: open data says 18:15, Routewise says 18:00')));
  assert.equal(muses.properties.source_url, SOURCES.open_data.url);
  assert.equal(muses.properties.route_traced, false);
  // In Routewise only.
  assert.equal(features.find((f) => f.id === 'thoth-2026').properties.field_sources.geometry, 'routewise');
  // The city's leftover test row never becomes a parade.
  assert.ok(!features.some((f) => /test/i.test(f.properties.name)));
  for (const f of features) assert.deepEqual(checkFeature(f), [], f.id);
});

test('permit applications: public parades get through, private and dead ones do not', () => {
  assert.equal(permitVerdict(permit('Krewe Mosaique')), null);
  assert.equal(permitVerdict(permit('Nine Times')), null);
  assert.equal(permitVerdict(permit('Example Wedding')), 'private event');
  assert.match(permitVerdict(permit('Example Steppers')), /^status "Permit Denied"/);
  assert.match(permitVerdict(permit('Non-profit')), /format/);
  // A private occasion is refused even when everything else about the row is in order.
  const row = { ...permit('Krewe Mosaique') };
  for (const word of ['Smith Birthday Second Line Parade', 'Acme Corporate Second Line', 'Jones Memorial Parade']) {
    assert.equal(permitVerdict({ ...row, descr: row.descr.replace('Krewe Mosaique Parade MG 2027', word) }), 'private event', word);
  }
  const { features } = build();
  assert.ok(!features.some((f) => /example/i.test(JSON.stringify(f.properties))));
});

test('permit applications: headline, organizer, times and route text', () => {
  assert.deepEqual(parseHeadline('Men & Ladies of Class SA&PC Second Line Parade 2025- 1738 Washington Ave - Verret Lounge- 10-19-2025'), {
    title: 'Men & Ladies of Class SA&PC Second Line Parade 2025',
    address: '1738 Washington Ave - Verret Lounge',
    date: '2025-10-19',
  });
  assert.equal(parseHeadline('second line parade from one hotel to another, 6:30 - 7:00 PM'), null);
  assert.equal(organizerSlug('Nine Times SA & PC Second Line Parade 2026'), 'nine-times');
  assert.equal(organizerSlug('Krewe Mosaique Parade MG 2027'), 'mosaique');
  assert.equal(organizerSlug('Krewe Du Vieux Mardi Gras Parade 2026'), 'krewe-du-vieux');

  const { record } = fromPermit(permit('Nine Times'));
  assert.equal(record.date, '2026-11-22');
  assert.equal(record.start_time, '2026-11-22T12:00:00-06:00');
  assert.equal(record.formation_time, '2026-11-22T11:00:00-06:00');
  assert.equal(record.end_time, '2026-11-22T16:00:00-06:00');
  assert.equal(record.category, 'second_line');
  assert.equal(record.start_address, '3301 Higgins Blvd (Thrive 9th Ward)');
  // "Route Sheet" means the route is on paper the city has not published.
  assert.equal(record.route_text, null);

  // A start time that cannot be right is dropped, not published.
  const slip = fromPermit({ ...permit('Nine Times'), descr: permit('Nine Times').descr.replace('Start: 12:00 PM', 'Start: 12:00 AM') }).record;
  assert.equal(slip.start_time, null);
  assert.equal(slip.formation_time, '2026-11-22T11:00:00-06:00');
});

test('permit applications the organizer wrote in their own words', () => {
  // The Krewe de Jeanne d'Arc's 2026 application: no "title - address - date" headline, a turn per line.
  const row = permit('This is a walking procession');
  assert.equal(permitVerdict(row), null);
  assert.deepEqual(parseProse(row.descr), { title: "Krewe de Jeanne d'Arc 2026 procession", address: null, date: '2026-01-06', prose: true });
  assert.equal(organizerSlug("Krewe de Jeanne d'Arc 2026 procession"), 'krewe-de-jeanne-darc');
  const { record } = fromPermit(row);
  assert.equal(record.start_address, '200 Bienville St');
  // Only the disband time says PM; the line-up and step-off clocks are read in the same evening.
  assert.equal(record.formation_time, '2026-01-06T17:30:00-06:00');
  assert.equal(record.start_time, '2026-01-06T19:30:00-06:00');
  assert.equal(record.end_time, '2026-01-06T21:00:00-06:00');
  // Turns and stops only: what happens at each stop, the asides and the logistics after the end are left out.
  assert.equal(
    record.route_text,
    "Right onto BIENVILLE. Right onto CHARTRES. STOP at HNOC/K PAUL BALCONY 416 CHARTRES. Right onto TOULOUSE. Left onto DECATUR. STOP at OSCAR DUNNE AMPHITHEATER. Continue onto N PETERS. Left onto URSULINE. Right on CHARTRES. STOP at 1116 CHARTRES/ST MARY'S. Right onto BARRACKS for 1 block. Right on FRENCH MARKET PLACE to disband at 9pm.",
  );
  // Written the same way but by no named organization: refused as private.
  assert.equal(permitVerdict(permit('We are walking')), 'private event');
});

test('a route that turns onto a street sets off along it the way it turned', () => {
  // "Left onto Decatur. Continue onto N Peters": N Peters meets Decatur both behind and ahead of
  // that corner. Having turned left, the route goes on downriver, to where Ursulines leaves N Peters.
  const { record } = fromPermit(permit('This is a walking procession'));
  const traced = traceRouteText(net, record.route_text, record.start_address);
  assert.deepEqual(traced.problems, []);
  assert.ok(traced.meters > 1700 && traced.meters < 2100, `length ${traced.meters}`);
  // It ends at Barracks and French Market Place, at the downriver end of the Quarter.
  const [endLng, endLat] = traced.line.at(-1);
  assert.ok(Math.abs(endLng - -90.0589) < 0.001 && Math.abs(endLat - 29.9604) < 0.001, `ends at ${endLng},${endLat}`);
});

test('route text stops before staffing notes and contact details', () => {
  const descr = 'Example Club SA & PC Second Line - 701 N Rampart - 1-09-2027\r\nRoute: 701 N Rampart right on St. Ann St.\r\nLeft on Bourbon St. Disband: Bourbon and Dumaine Formation: 4:00PM\r\n250 marchers\r\nOfficer A. Example, 504-555-0100';
  assert.equal(routeText(descr), '701 N Rampart right on St. Ann St. Left on Bourbon St. Disband: Bourbon and Dumaine');
  assert.equal(routeText('Title - 1 Main St - 1-09-2027\r\nRoute: call 504-555-0100 for the route'), null);
  assert.equal(routeText('Title - 1 Main St - 1-09-2027\r\nRoute: Route Sheet Attached'), null);
});

test('street names resolve against the city centerlines, typos and all', () => {
  assert.deepEqual(resolveStreet(net, 'St. Ann St.'), ['saint ann street']);
  assert.deepEqual(resolveStreet(net, 'Governor Nichols Street'), ['governor nicholls street']);
  assert.deepEqual(resolveStreet(net, 'N. Rampart'), ['north rampart street']);
  // Half a name is not a street.
  assert.deepEqual(resolveStreet(net, 'S.'), []);
  assert.deepEqual(resolveStreet(net, 'Nonesuch Blvd'), []);
});

test('a written route becomes a line along the streets it names', () => {
  const { record } = fromPermit(permit('Krewe Mosaique'));
  const parsed = parseRoute(net, record.route_text, record.start_address);
  assert.deepEqual(parsed.start, { number: 701, street: 'N Rampart' });
  assert.deepEqual(
    parsed.steps.map((s) => `${s.turn ?? '-'} ${s.street}`),
    ['- St. Ann Street', 'left Bourbon Street', 'right Governor Nichols Street', 'right Royal Street', 'left St. Ann Street', 'left Chartres Street', '- St. Philip Street'],
  );
  const traced = traceRouteText(net, record.route_text, record.start_address);
  assert.deepEqual(traced.problems, []);
  assert.ok(traced.meters > 1500 && traced.meters < 2100, `length ${traced.meters}`);
  const [startLng, startLat] = traced.line[0];
  assert.ok(Math.abs(startLng - -90.0687) < 0.002 && Math.abs(startLat - 29.9614) < 0.002);

  // A loop back to where it began (the Lafcadio route), ending at the address the text gives.
  const loop = fromPermit(permit('Krewe of Lafcadio')).record;
  const lafcadio = traceRouteText(net, loop.route_text, loop.start_address);
  assert.deepEqual(lafcadio.problems, []);
  assert.ok(lafcadio.meters > 3000 && lafcadio.meters < 4000, `length ${lafcadio.meters}`);
});

test('the tracer refuses rather than guesses', () => {
  // A made-up corner: Main Street runs east and ends at Oak Avenue, which runs north from there.
  const corner = buildNetwork([
    { properties: { FULLNAME: 'Main Street', FROMLEFT: 100, TOLEFT: 198, FROMRIGHT: 101, TORIGHT: 199 }, geometry: { type: 'LineString', coordinates: [[-90.07, 29.96], [-90.069, 29.96]] } },
    { properties: { FULLNAME: 'Main Street', FROMLEFT: 200, TOLEFT: 298, FROMRIGHT: 201, TORIGHT: 299 }, geometry: { type: 'LineString', coordinates: [[-90.069, 29.96], [-90.068, 29.96]] } },
    { properties: { FULLNAME: 'Oak Avenue', FROMLEFT: 100, TOLEFT: 198, FROMRIGHT: 101, TORIGHT: 199 }, geometry: { type: 'LineString', coordinates: [[-90.068, 29.96], [-90.068, 29.961]] } },
    { properties: { FULLNAME: 'Elm Street', FROMLEFT: 100, TOLEFT: 198, FROMRIGHT: 101, TORIGHT: 199 }, geometry: { type: 'LineString', coordinates: [[-90.07, 29.97], [-90.068, 29.97]] } },
  ]);
  const start = { number: 100, street: 'Main St' };
  assert.deepEqual(trace(corner, { start, steps: [{ street: 'Oak Ave', turn: 'left' }, { address: { number: 198, street: 'Oak Ave' } }] }).problems, []);
  // The text says right, the streets say left.
  const wrongWay = trace(corner, { start, steps: [{ street: 'Oak Ave', turn: 'right' }] });
  assert.equal(wrongWay.line, null);
  assert.match(wrongWay.problems[0], /the text says right, but the streets meet the other way/);
  // A street the city has no record of.
  const unknown = trace(corner, { start, steps: [{ street: 'Nonesuch Blvd', turn: 'left' }] });
  assert.equal(unknown.line, null);
  assert.match(unknown.problems[0], /no such street/);
  // Two streets that never meet.
  const apart = trace(corner, { start, steps: [{ street: 'Elm Street', turn: 'left' }] });
  assert.equal(apart.line, null);
  assert.match(apart.problems[0], /does not meet/);
  // A stop the text lists by address, far from where the line went.
  const stray = trace(corner, { start, steps: [{ street: 'Oak Ave', turn: 'left' }, { address: { number: 150, street: 'Elm Street' } }] });
  assert.equal(stray.line, null);
  assert.match(stray.problems[0], /which the text lists as a stop/);
  // No start, no line.
  assert.equal(traceRouteText(net, 'Left on Bourbon Street', 'Armstrong Park').line, null);
});

test('permit parades carry their application, and a traced line is labelled as traced', () => {
  const { features } = build();
  const mosaique = features.find((f) => f.id === 'mosaique-2027');
  const p = mosaique.properties;
  assert.equal(p.category, 'mardi_gras');
  assert.equal(p.krewe, 'Krewe Mosaique');
  assert.equal(p.source_url, 'https://data.nola.gov/resource/aib5-en5t.json?permitnumber=26-25432-SPMA');
  assert.deepEqual(p.sources, [p.source_url, SOURCES.centerlines.url]);
  assert.equal(p.route_traced, true);
  assert.equal(p.permit_status, 'Application Review');
  assert.equal(mosaique.geometry.type, 'LineString');
  assert.deepEqual(checkFeature(mosaique), []);

  const nineTimes = features.find((f) => f.id === 'nine-times-2026-11-22');
  assert.equal(nineTimes.geometry, null);
  assert.equal(nineTimes.properties.route_traced, false);
  assert.deepEqual(nineTimes.properties.start_point, [-90.03298, 29.9951]);
});

test('checkFeature: nothing is publishable without an official source', () => {
  const { features } = build();
  const f = structuredClone(features.find((x) => x.id === 'muses-2026'));
  f.properties.source_url = 'https://example.com/parades/muses';
  assert.match(checkFeature(f).join(' '), /not a City of New Orleans address/);
  const g = structuredClone(features.find((x) => x.id === 'mosaique-2027'));
  g.properties.route_text = null;
  assert.match(checkFeature(g).join(' '), /no official route text/);
});

test('mergeWithPrevious keeps parades the city no longer serves, and remembers when each first appeared', () => {
  const { features } = build();
  const first = mergeWithPrevious(structuredClone(features), [], '2026-11-12');
  const later = mergeWithPrevious(structuredClone(features).filter((f) => f.id !== 'muses-2026'), first, '2026-12-01');
  assert.equal(later.length, first.length);
  assert.equal(later.find((f) => f.id === 'muses-2026').properties.first_seen, '2026-11-12');
  assert.equal(later.find((f) => f.id === 'mosaique-2027').properties.first_seen, '2026-11-12');
});

test('site: parades group by organization, and pages show the city record honestly', () => {
  const { features } = build();
  for (const f of features) f.properties.first_seen = '2026-11-12';
  const orgs = paradeOrgs(features, '2026-11-12');
  // Calendar order by each organization's next parade, listed or likely: Jeanne d'Arc's Twelfth Night
  // (Jan 6, from its last one) comes before Mosaique's listed Jan 9.
  assert.deepEqual(orgs.slice(0, 3).map((o) => o.slug), ['nine-times', 'krewe-de-jeanne-darc', 'mosaique']);
  const ctx = { config: { siteName: 'NOLA.Today', siteUrl: 'https://nola.today', repo: 'x/y', mapbox: { token: null } }, url: (p) => p, asset: (p) => p };

  const page = paradePage(ctx, orgs.find((o) => o.slug === 'mosaique'), { today: '2026-11-12' });
  assert.match(page, /<h1>Krewe Mosaique<\/h1>/);
  // Laid out like a venue's schedule: a day, a time, a title that opens that day on the map.
  assert.match(page, /<h2>Upcoming parades<\/h2>/);
  assert.match(page, /<time class="event-time" datetime="2027-01-09T18:00:00-06:00">6 pm<\/time>/);
  assert.match(page, /<a href="\/\?date=2027-01-09&parade=mosaique-2027">Krewe Mosaique Parade MG 2027<\/a>/);
  // The only fine print is the source.
  assert.match(page, /Source: City of New Orleans, <a href="https:\/\/data\.nola\.gov\/resource\/aib5-en5t\.json\?permitnumber=26-25432-SPMA"/);
  assert.doesNotMatch(page, /as filed with the city|Turn left onto Bourbon|Application Review|Recent parades/);

  // Nothing coming: no empty "Upcoming" section, just what it rolled last.
  const past = paradePage(ctx, orgs.find((o) => o.slug === 'muses'), { today: '2026-11-12' });
  assert.doesNotMatch(past, /Upcoming parades/);
  assert.match(past, /<h2>Recent parades<\/h2>/);
  assert.match(past, /<span class="day-date">February 12<\/span>/);

  const directory = paradesPage(ctx, orgs, { today: '2026-11-12', sources: [SOURCES.permits] });
  assert.match(directory, /href="\/parades\/mosaique"/);
  assert.match(directory, /Permit Application Data/);

  const onMap = mapParade(features.find((f) => f.id === 'mosaique-2027'));
  assert.equal(onMap.slug, 'mosaique');
  assert.equal(onMap.g.type, 'LineString');
  assert.match(routeSvg(features.find((f) => f.id === 'mosaique-2027')), /^<svg class="route-thumb"/);
  assert.equal(routeSvg(features.find((f) => f.id === 'nine-times-2026-11-22')), null);
});

test('site: the directory is one schedule in calendar order, projecting dates not yet listed', () => {
  const { features } = build();
  const ctx = { config: { siteName: 'NOLA.Today', siteUrl: 'https://nola.today', repo: 'x/y', mapbox: {} }, url: (p) => p, asset: (p) => p };
  const orgs = paradeOrgs(features, '2026-11-12');
  const page = paradesPage(ctx, orgs, { today: '2026-11-12', sources: [] });
  assert.match(page, /<title>New Orleans Parade Schedule – Mardi Gras 2027 Parades &amp; Second Lines – NOLA\.Today<\/title>/);
  assert.match(page, /<h1>New Orleans parade schedule<\/h1>/);
  // No sections: one list of days, links to the parts that have pages of their own.
  assert.doesNotMatch(page, /<h2>(Mardi Gras|Recent|Second lines)/);
  assert.match(page, /<a href="\/parades\/mardi-gras">Mardi Gras 2027<\/a>/);
  assert.match(page, /<a href="\/parades\/second-lines">Second lines<\/a>/);
  // Every organization is on it once it has a date, listed or projected, so every page is linked.
  for (const o of orgs) assert.ok(page.includes(`<a href="/parades/${o.slug}">`), o.slug);
  // Days run in calendar order.
  const days = [...page.matchAll(/<time class="event-time" datetime="(\d{4}-\d\d-\d\d)/g)].map((m) => m[1]);
  assert.deepEqual(days, [...days].sort());
  // Muses has no 2027 date yet: it sits on Mardi Gras 2027 minus the same days, at last year's time, saying when that was.
  assert.match(page, /<li class="event parade-event is-projected">\s*<time class="event-time" datetime="2027-02-04T\d\d:\d\d">\d[^<]* [ap]m<\/time>\s*<span><span class="event-title"><a href="\/parades\/muses">[^<]+<\/a><\/span><span class="event-meta muted">Unverified · previously on Feb 12, 2026<\/span>/);
  // Mosaique's 2027 permit is listed: its time and start show.
  assert.match(page, /<a href="\/parades\/mosaique">Krewe Mosaique<\/a><\/span><span class="event-meta muted">Starts /);
  // Mardi Gras day is marked on its heading.
  const muses = features.find((f) => f.properties.krewe_slug === 'muses');
  const onFatTuesday = { ...muses, properties: { ...muses.properties, id: 'muses-mg', date: '2027-02-09', start_time: '2027-02-09T18:00:00-06:00' } };
  const tagged = paradesPage(ctx, paradeOrgs([onFatTuesday], '2026-11-12'), { today: '2026-11-12', sources: [] });
  assert.match(tagged, /<span class="day-date">February 9, 2027<\/span> <span class="day-tag">Mardi Gras<\/span>/);
  const ld = JSON.parse(page.match(/<script type="application\/ld\+json">(.+?)<\/script>/s)[1]);
  // Only listed parades are events; a projected date is not.
  const events = ld['@graph'].filter((n) => n['@type'] === 'Event');
  assert.ok(events.some((n) => n.name.includes('Mosaique')));
  assert.ok(!events.some((n) => /Muses/.test(n.name)));
  assert.ok(ld['@graph'].some((n) => n['@type'] === 'ItemList'));

  const carnival = paradesPage(ctx, orgs, { today: '2026-11-12', sources: [], view: 'mardi-gras' });
  assert.match(carnival, /<h1>Mardi Gras 2027 parade schedule<\/h1>/);
  assert.match(carnival, /Mardi Gras day is Tuesday, February 9, 2027\./);
  assert.match(carnival, /<link rel="canonical" href="https:\/\/nola\.today\/parades\/mardi-gras">/);
  assert.match(carnival, /<a href="\/parades\/mardi-gras" aria-current="page">/);
  assert.match(carnival, /href="\/parades\/muses"/);
  assert.doesNotMatch(carnival, /href="\/parades\/nine-times"/);

  const lines = paradesPage(ctx, orgs, { today: '2026-11-12', sources: [], view: 'second-lines' });
  assert.match(lines, /href="\/parades\/nine-times"/);
  assert.doesNotMatch(lines, /href="\/parades\/muses"/);

  const recent = paradesPage(ctx, orgs, { today: '2026-11-12', sources: [], view: 'recent' });
  assert.match(recent, /<h1>Recent second lines and parades<\/h1>/);
  assert.match(recent, /href="\/parades\/muses"/);
  const recentDays = [...recent.matchAll(/<time class="event-time" datetime="(\d{4}-\d\d-\d\d)/g)].map((m) => m[1]);
  assert.deepEqual(recentDays, [...recentDays].sort().reverse());
  assert.ok(recentDays.every((d) => d < '2026-11-12' && d >= '2025-11-12'));
});

test('site: a start address is shown as its street, without the number or place name', () => {
  assert.equal(startStreet('3301 Higgins Blvd (Thrive 9th Ward)'), 'Higgins Blvd');
  assert.equal(startStreet('1738 Washington Ave - Verret Lounge'), 'Washington Ave');
  assert.equal(startStreet('900 N Villere 9 (Treme Center)'), 'N Villere');
  assert.equal(startStreet('2626 magnolia st'), 'Magnolia St');
  assert.equal(startStreet('1424 Hero Blvd.'), 'Hero Blvd');
  assert.equal(startStreet('St Charles Ave & Josephine Ave'), 'St Charles Ave and Josephine Ave');
  assert.equal(startStreet('St Phillip St and N Villere St (Treme Center)'), 'St Phillip St and N Villere St');
  assert.equal(startStreet(null), null);
  assert.equal(startStreet('1234'), null);
});

test('site: map pictures, the street line and the website button', () => {
  const { features } = build();
  const websites = { mosaique: 'https://example.org/' };
  const orgs = paradeOrgs(features, '2026-11-12', { websites });
  const ctx = {
    config: { siteName: 'NOLA.Today', siteUrl: 'https://nola.today', repo: 'x/y', mapbox: { token: 'pk.test', styleDark: 'u/dark', styleLight: 'u/light' } },
    url: (p) => p,
    asset: (p) => p,
  };
  const routed = features.find((f) => f.id === 'mosaique-2027');
  const unrouted = features.find((f) => f.id === 'nine-times-2026-11-22');

  // A route is framed with room left at the bottom, where the page fades the picture out.
  const banner = paradeMapUrl(ctx, routed, 'dark', 'banner');
  assert.match(banner, /\/static\/path-5\+ffa500-0\.9\(.+\)\/auto\/1280x460@2x\?padding=90,70,150,70&/);
  // No route: a map of the area around the start, with no marker drawn on it.
  const area = paradeMapUrl(ctx, unrouted, 'light', 'card');
  assert.match(area, /\/styles\/v1\/u\/light\/static\/-?\d+\.\d+,\d+\.\d+,13\.5,0\/400x225@2x\?/);
  assert.doesNotMatch(area, /pin-|path-/);

  const page = paradePage(ctx, orgs.find((o) => o.slug === 'mosaique'), { today: '2026-11-12' });
  assert.match(page, /<picture class="only-dark"><source media="\(max-width: 700px\)"/);
  assert.match(page, /<a class="button primary" href="https:\/\/example\.org\/" rel="noopener">Visit website<\/a>/);
  const nine = paradePage(ctx, orgs.find((o) => o.slug === 'nine-times'), { today: '2026-11-12' });
  assert.match(nine, /<p class="venue-address">Starts on [^<0-9]+<\/p>/);
  assert.doesNotMatch(nine, /Visit website/);
  assert.match(nine, /Map of the area where/);

  const directory = paradesPage(ctx, orgs, { today: '2026-11-12', sources: [] });
  const address = unrouted.properties.start_address;
  assert.ok(/^\d/.test(address));
  assert.ok(!directory.includes(address) && !nine.includes(address));
});

test('websites.json: every entry is an https address for an organization in the data', () => {
  const sites = loadWebsites();
  const slugs = new Set(JSON.parse(fs.readFileSync(new URL('../data/parades/parades.geojson', import.meta.url), 'utf8')).features.map((f) => f.properties.krewe_slug));
  for (const slug of Object.keys(sites)) assert.ok(slugs.has(slug), `${slug} is not a parade organization`);
});

test('site: photos show beside the name with their credit', () => {
  const { features } = build();
  const credit = { author: 'A. Photographer', license: 'CC BY-SA 4.0', licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0', source: 'https://commons.wikimedia.org/wiki/File:Example.jpg', via: 'Wikimedia Commons' };
  const photo = (n) => ({ file: `mosaique-${n}.jpg`, width: 1200, height: 800, alt: `Photo ${n}`, credit });
  const ctx = {
    config: { siteName: 'NOLA.Today', siteUrl: 'https://nola.today', repo: 'x/y', mapbox: { token: 'pk.test', styleDark: 'u/dark', styleLight: 'u/light' } },
    url: (p) => p,
    asset: (p) => p,
  };
  const pageFor = (photos, slug = 'mosaique') => {
    const orgs = paradeOrgs(features, '2026-11-12', { photos });
    return { orgs, page: paradePage(ctx, orgs.find((o) => o.slug === slug), { today: '2026-11-12' }) };
  };

  // Several photos: a strip, each photo with its own credit, and the route map still on the page.
  const three = pageFor({ mosaique: [photo(1), photo(2), photo(3)] });
  assert.match(three.page, /data-photo-strip/);
  assert.equal(three.page.match(/<figure class="photo-slide">/g).length, 3);
  assert.equal(three.page.match(/Photo by <a href="https:\/\/commons\.wikimedia\.org\/wiki\/File:Example\.jpg" rel="noopener">A\. Photographer<\/a>, <a href="https:\/\/creativecommons\.org\/licenses\/by-sa\/4\.0" rel="license noopener">CC BY-SA 4\.0<\/a>, via Wikimedia Commons/g).length, 3);
  assert.match(three.page, /Map of the Krewe Mosaique route/);
  assert.match(three.page, /<meta property="og:image" content="https:\/\/nola\.today\/images\/parades\/mosaique-1\.jpg"/);

  // One photo needs no strip.
  const one = pageFor({ mosaique: [photo(1)] });
  assert.doesNotMatch(one.page, /data-photo-strip/);
  assert.match(one.page, /src="\/images\/parades\/mosaique-1-600\.jpg"/);

  // No photos: the page is as it was.
  assert.doesNotMatch(pageFor({}).page, /parade-photos|photo-slide/);
});

test('photos.json: every photo is on disk with a credit, for an organization in the data', () => {
  const photos = loadPhotos();
  const slugs = new Set(JSON.parse(fs.readFileSync(new URL('../data/parades/parades.geojson', import.meta.url), 'utf8')).features.map((f) => f.properties.krewe_slug));
  const used = new Set();
  for (const [slug, list] of Object.entries(photos)) {
    assert.ok(slugs.has(slug), `${slug} is not a parade organization`);
    for (const photo of list) {
      used.add(photo.file).add(photo.file.replace(/\.jpg$/, '-600.jpg'));
    }
  }
  // Nothing in the folder that no page shows.
  const dir = new URL('../public/images/parades/', import.meta.url);
  for (const file of fs.existsSync(dir) ? fs.readdirSync(dir) : []) assert.ok(used.has(file), `public/images/parades/${file} is not in photos.json`);
});

test('site: the directory is in order of each organization’s next parade, listed or likely', () => {
  const f = (slug, date, category = 'second_line') => ({ id: `${slug}-${date}`, geometry: null, properties: { krewe_slug: slug, name: slug, date, category } });
  const features = [
    f('listed-dec', '2026-12-20'),
    f('sunday-last-nov', '2025-11-30'), // comes back on a Sunday a year on: 2026-11-29
    f('sunday-last-oct', '2026-10-11'), // next fall: 2027-10-10
    f('bacchus', '2026-02-15', 'mardi_gras'), // Sunday before Mardi Gras: 2027-02-07
    f('joan', '2026-01-06', 'mardi_gras'), // Twelfth Night keeps its date: 2027-01-06
    f('listed-jan', '2027-01-06'),
  ];
  const orgs = paradeOrgs(features, '2026-11-12');
  assert.deepEqual(orgs.map((o) => o.slug), ['sunday-last-nov', 'listed-dec', 'listed-jan', 'joan', 'bacchus', 'sunday-last-oct']);
  assert.deepEqual(orgs.map((o) => o.next), ['2026-11-29', '2026-12-20', '2027-01-06', '2027-01-06', '2027-02-07', '2027-10-10']);
});

test('expectedNext: Carnival parades follow Mardi Gras, which moves with Easter', () => {
  assert.equal(mardiGras(2026), '2026-02-17');
  assert.equal(mardiGras(2027), '2027-02-09');
  assert.equal(mardiGras(2028), '2028-02-29');
  assert.equal(expectedNext({ date: '2026-02-17', category: 'mardi_gras' }, '2026-11-15'), '2027-02-09');
  assert.equal(expectedNext({ date: '2026-01-31', category: 'mardi_gras' }, '2026-11-15'), '2027-01-23');
  assert.equal(expectedNext({ date: '2025-11-16', category: 'second_line' }, '2026-11-15'), '2026-11-15');
});

test('organizer announcements: a date and time from the organization’s own site, until the city has the parade', () => {
  const websites = { 'joan-of-arc': 'https://joanofarcparade.org/' };
  const krewesHere = [{ slug: 'joan-of-arc', name: "Krewe de Jeanne d'Arc", match: ['Joan of Arc', "Jeanne d'Arc"], category: 'mardi_gras' }];
  const entry = { krewe_slug: 'joan-of-arc', name: 'Joan of Arc Procession', date: '2027-01-06', start_time: '19:30', end_time: '21:30', source_url: 'https://joanofarcparade.org/who-we-are/parade-route/', checked: '2026-11-13' };
  const [announced] = loadAnnounced({ entries: [entry], websites, krewes: krewesHere });
  assert.equal(announced.start_time, '2027-01-06T19:30:00-06:00');

  // Only from the organization's own confirmed site, and only for an organization the data knows.
  assert.throws(() => loadAnnounced({ entries: [{ ...entry, source_url: 'https://www.mardigrasneworleans.com/joan' }], websites, krewes: krewesHere }), /own site/);
  assert.throws(() => loadAnnounced({ entries: [entry], websites: {}, krewes: krewesHere }), /no confirmed website/);
  assert.throws(() => loadAnnounced({ entries: [{ ...entry, krewe_slug: 'nobody' }], websites, krewes: krewesHere }), /not in krewes\.json/);
  assert.throws(() => loadAnnounced({ entries: [{ ...entry, start_time: '7:30 pm' }], websites, krewes: krewesHere }), /HH:MM/);

  // On its own it becomes a parade with no route, sourced to the organizer's page.
  const alone = buildFeatures([announced], { krewes: krewesHere, sources }).features;
  assert.equal(alone.length, 1);
  const f = alone[0];
  assert.equal(f.id, 'joan-of-arc-2027');
  assert.equal(f.geometry, null);
  assert.equal(f.properties.krewe, "Krewe de Jeanne d'Arc");
  assert.equal(f.properties.source_url, entry.source_url);
  assert.deepEqual(f.properties.field_sources, { geometry: null, schedule: 'organizer' });
  assert.deepEqual(checkFeature(f), []);
  // It may never carry a route.
  assert.match(checkFeature({ ...f, geometry: { type: 'LineString', coordinates: [[-90.06, 29.95], [-90.05, 29.96]] } }).join(), /no route/);

  // Once the city has an application for that season, the city's record replaces it.
  const { record } = fromPermit({ ...permit('This is a walking procession'), descr: permit('This is a walking procession').descr.replaceAll('2026', '2027'), d_create: '2027-01-02T00:00:00.000' });
  const both = buildFeatures([announced, record], { krewes: krewesHere, sources }).features;
  assert.equal(both.length, 1);
  assert.equal(both[0].properties.field_sources.schedule, 'permits');
  assert.equal(both[0].properties.source_url.includes('data.nola.gov'), true);
});

test('organizer announcements: a parade set on a day of Carnival is dated from the coming Mardi Gras', () => {
  const websites = { 'red-beans': 'https://kreweofredbeans.org/' };
  const krewesHere = [{ slug: 'red-beans', name: 'Krewe of Red Beans', match: ['Red Beans'], category: 'mardi_gras' }];
  const entry = { krewe_slug: 'red-beans', name: 'Red Beans Parade', mardi_gras_offset: -1, source_url: 'https://kreweofredbeans.org/', checked: '2026-12-04' };
  const load = (today, e = entry) => loadAnnounced({ entries: [e], websites, krewes: krewesHere, today });
  // Lundi Gras, the day before Mardi Gras, in whichever season comes next.
  assert.equal(mardiGrasDay(-1, '2026-12-04'), '2027-02-08');
  assert.equal(load('2026-12-04')[0].date, '2027-02-08');
  assert.equal(load('2027-02-08')[0].date, '2027-02-08');
  assert.equal(load('2027-02-09')[0].date, '2028-02-28'); // Mardi Gras 2028 is Feb 29, a leap day
  assert.equal(load('2026-01-10', { ...entry, start_time: '14:00' })[0].start_time, '2026-02-16T14:00:00-06:00');

  assert.throws(() => load('2026-12-04', { ...entry, date: '2027-02-08' }), /either "date" or "mardi_gras_offset"/);
  assert.throws(() => load('2026-12-04', { ...entry, mardi_gras_offset: 1 }), /mardi_gras_offset/);
  assert.throws(() => load('2026-12-04', { ...entry, mardi_gras_offset: '-1' }), /mardi_gras_offset/);

  const [f] = buildFeatures(load('2026-12-04'), { krewes: krewesHere, sources }).features;
  assert.equal(f.id, 'red-beans-2027');
  assert.equal(f.properties.date, '2027-02-08');
  assert.deepEqual(checkFeature(f), []);
});

test('announced.json: every entry is on its organization’s own confirmed site', () => {
  for (const r of loadAnnounced()) assert.ok(r.source_url.startsWith('https://'), r.slug);
});

test('site: a date from the organizer is credited to its site, and the page keeps the city’s last map', () => {
  const krewesHere = [{ slug: 'joan-of-arc', name: "Krewe de Jeanne d'Arc", match: ['Joan of Arc', "Jeanne d'Arc"], category: 'mardi_gras' }];
  const [announced] = loadAnnounced({
    entries: [{ krewe_slug: 'joan-of-arc', name: 'Joan of Arc Procession', date: '2027-01-06', start_time: '19:30', source_url: 'https://joanofarcparade.org/who-we-are/parade-route/', checked: '2026-11-13' }],
    websites: { 'joan-of-arc': 'https://joanofarcparade.org/' },
    krewes: krewesHere,
  });
  const { record } = fromPermit(permit('This is a walking procession'));
  record.geometry = { type: 'LineString', coordinates: [[-90.0642, 29.9526], [-90.0589, 29.9604]] };
  const { features } = buildFeatures([announced, record], { krewes: krewesHere, sources });
  const [org] = paradeOrgs(features, '2026-11-13');
  assert.equal(org.upcoming[0].properties.field_sources.schedule, 'organizer');
  assert.equal(org.featured.properties.id, 'joan-of-arc-2026');
  const ctx = { config: { siteName: 'NOLA.Today', siteUrl: 'https://nola.today', repo: 'x/y', mapbox: { token: null } }, url: (p) => p, asset: (p) => p };
  const page = paradePage(ctx, org, { today: '2026-11-13' });
  assert.match(page, /Source: City of New Orleans, <a [^>]*>permit application 26-00042-SPMA<\/a>; <a href="https:\/\/joanofarcparade\.org\/who-we-are\/parade-route\/"[^>]*>the organizer’s website<\/a>/);
  assert.match(page, /Date from the organizer’s own website/);
});

test('site: a parade page shows where it starts and ends, and the other parades that day', () => {
  const { features } = build();
  const ctx = { config: { siteName: 'NOLA.Today', siteUrl: 'https://nola.today', repo: 'x/y', mapbox: {} }, url: (p) => p, asset: (p) => p };
  const muses = features.find((f) => f.properties.krewe_slug === 'muses');
  const twin = { ...muses, id: 'chaos-2026', properties: { ...muses.properties, id: 'chaos-2026', name: 'Chaos', krewe: 'Knights of Chaos', krewe_slug: 'chaos', start_time: muses.properties.start_time.replace(/T\d\d:\d\d/, 'T16:30') } };
  const orgs = paradeOrgs([...features, twin], '2026-11-12');
  const page = paradePage(ctx, orgs.find((o) => o.slug === 'muses'), { today: '2026-11-12', orgs });
  const { formation, disband } = muses.properties;
  assert.ok(formation && disband);
  assert.ok(page.includes(`<p class="venue-address">Starts at ${formation.replace(/\.$/, '')}, ends at ${disband.replace(/\.$/, '')}</p>`));
  // The other krewes that day are named under the parade, linked to their pages.
  assert.match(page, /<span class="event-meta muted same-day">Same day as <a href="\/parades\/chaos">Chaos<\/a><\/span>/);
  // Alone that day: nothing added.
  const alone = paradePage(ctx, orgs.find((o) => o.slug === 'nine-times'), { today: '2026-11-12', orgs });
  assert.doesNotMatch(alone, /Same day as/);
});

test('site: event data gives the start street, coordinates from a start address, and an image', () => {
  const { features } = build();
  const ctx = { config: { siteName: 'NOLA.Today', siteUrl: 'https://nola.today', repo: 'x/y', mapbox: { token: 'pk.test', styleDark: 'u/dark', styleLight: 'u/light' } }, url: (p) => p, asset: (p) => p };
  const orgs = paradeOrgs(features, '2026-11-12');
  const page = paradePage(ctx, orgs.find((o) => o.slug === 'mosaique'), { today: '2026-11-12', orgs });
  const ld = JSON.parse(page.match(/<script type="application\/ld\+json">(.+?)<\/script>/s)[1]);
  const event = ld['@graph'].find((n) => n['@type'] === 'Event');
  assert.equal(event.location.address.streetAddress, 'N Rampart');
  assert.equal(typeof event.location.geo.latitude, 'number');
  assert.match(event.image[0], /^https:\/\/api\.mapbox\.com\/.+\/1200x630\?/);
});
