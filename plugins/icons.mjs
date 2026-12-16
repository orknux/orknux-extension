/*
 * Writes every plugin's icons — two of each, and that is the point.
 *
 * ## Why two, rather than one in `currentColor`
 *
 * These files were `currentColor` until it was pointed out that a marketplace
 * almost certainly renders one with `<img src="icon.svg">`. An SVG loaded that
 * way is *its own document*: it inherits no `color` from the page around it,
 * so `currentColor` resolves to the initial value — black — and a black glyph
 * on a dark listing is an empty square. `currentColor` only ever worked
 * because the page I was checking it on inlined the markup.
 *
 * So each plugin gets an explicit pair:
 *
 *   icon.svg        the dark glyph, for a light listing — what a manifest names
 *   icon-white.svg  the same glyph in white, for a dark one
 *
 * Both carry a real colour on a fill or a stroke attribute, which survives
 * whatever sanitizing a marketplace does to uploaded markup and needs nothing
 * from the page. Whoever shows a listing picks the one that suits its ground.
 *
 * ## Where the marks come from
 *
 * [simple-icons] is CC0 — the collection is public domain, each trademark stays
 * its owner's, and using one here is the use trademark law has always allowed:
 * saying what a plugin works with.
 *
 * [Font Awesome Free] is **CC BY 4.0**, which is why every file written from it
 * carries the attribution in a comment. It is here for the two marks
 * simple-icons will not carry: Slack asked for theirs to be removed, and
 * Microsoft's went the same way. What Font Awesome publishes is its own
 * monochrome rendering of each, under a licence that permits redistributing it
 * — these are *Font Awesome's glyphs of* those marks rather than assets from
 * the vendors' own brand portals, and the difference is worth stating. Anyone
 * wanting the exact artwork should take it from those portals under those
 * companies' terms and write it over these files.
 *
 * `teams` wears the Microsoft mark, because no Teams-specific glyph is
 * published.
 *
 * MuseScore is the exception: neither collection publishes its mark, so its
 * plugin wears a glyph drawn here - two beamed notes - rather than a copy of
 * the logo made by hand. Drawn here and not beside the plugin, so that every
 * icon in the repository comes out of one place and every one of them has
 * both variants.
 *
 *     docker compose run --rm dev npm run build:icons --workspace @orknux/plugins
 */

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as simple from 'simple-icons';
import * as brands from '@fortawesome/free-brands-svg-icons';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The two colours, and the files they are written to. */
const VARIANTS = [
  { file: 'icon.svg', colour: '#1E232B', for: 'a light listing' },
  { file: 'icon-white.svg', colour: '#FFFFFF', for: 'a dark listing' },
];

/** What CC BY 4.0 asks in return, carried in every file it applies to. */
const ATTRIBUTION = 'Font Awesome Free (https://fontawesome.com) — icons licensed CC BY 4.0.';

/** Which plugin wears which mark, and out of which collection. */
const BRANDED = [
  { plugin: 'anki', from: 'simple', icon: 'siAnki' },
  { plugin: 'github', from: 'simple', icon: 'siGithub' },
  { plugin: 'gmail', from: 'simple', icon: 'siGmail' },
  { plugin: 'confluence', from: 'simple', icon: 'siConfluence' },
  { plugin: 'figma', from: 'simple', icon: 'siFigma' },
  { plugin: 'grafana', from: 'simple', icon: 'siGrafana' },
  { plugin: 'jira', from: 'simple', icon: 'siJira' },
  { plugin: 'jenkins', from: 'simple', icon: 'siJenkins' },
  { plugin: 'kafka', from: 'simple', icon: 'siApachekafka' },
  { plugin: 'miro', from: 'simple', icon: 'siMiro' },
  { plugin: 'prometheus', from: 'simple', icon: 'siPrometheus' },
  { plugin: 'rancher', from: 'simple', icon: 'siRancher' },
  { plugin: 'wikipedia', from: 'simple', icon: 'siWikipedia' },
  { plugin: 'slack', from: 'brands', icon: 'faSlack' },
  { plugin: 'teams', from: 'brands', icon: 'faMicrosoft' },
];

/** A collection's own spelling of a name is not always the one to show. */
const TITLES = { slack: 'Slack', microsoft: 'Microsoft' };

/**
 * The ones with nothing to borrow, drawn as strokes rather than filled paths —
 * which is why they would carry their weight and caps with them.
 *
 * MuseScore is here because simple-icons and Font Awesome both lack its mark:
 * two eighth notes under one beam, which says "music notation" without
 * pretending to be the logo. The next plugin without a mark belongs here too,
 * rather than having a hand-written file beside it, which is how an icon ends
 * up with one variant.
 */
const DRAWN = [
  {
    /*
     * Neither collection carries an Azure mark - simple-icons dropped
     * Microsoft's, and Font Awesome draws none for Azure - and the logo is not
     * ours to copy by hand: a cloud, which says what the plugin manages.
     */
    plugin: 'azure',
    title: 'Azure',
    paths: [
      'M7 18.5h10.5a4 4 0 0 0 .55-7.96A6 6 0 0 0 6.62 9.06A4.75 4.75 0 0 0 7 18.5z',
    ],
  },
  {
    /* Nor TubeAlfred: a screen with a play mark, and a line of transcript under it. */
    plugin: 'tubealfred',
    title: 'TubeAlfred',
    paths: [
      'M4.5 3.5h15a2 2 0 0 1 2 2v9a2 2 0 0 1 -2 2h-15a2 2 0 0 1 -2 -2v-9a2 2 0 0 1 2 -2z',
      'M10 7.25v5.5l4.5 -2.75z',
      'M5.5 20.5h13',
    ],
  },
  {
    /* Neither collection has ActiveMQ either: a message going into a queue of two and out the far end. */
    plugin: 'activemq',
    title: 'ActiveMQ',
    paths: [
      'M1.5 12h5',
      'M4.5 9.5L7 12l-2.5 2.5',
      'M9.5 7.5h4v9h-4z',
      'M15.5 7.5h4v9h-4z',
      'M19.5 12h3',
    ],
  },
  {
    /*
     * A game rather than a service, so there is no mark to borrow: a knight,
     * the piece nobody mistakes for anything else - the same outline the
     * plugin's board picture draws, scaled down.
     */
    plugin: 'chess',
    title: 'Chess',
    why: 'a game has no mark to borrow',
    paths: [
      'M8.79 19.64h11.61c0-4.28-.73-7.64-2.44-10.39c-1.53-2.57-3.85-4.28-6.42-4.89l-.92-1.83l-1.22 2.14c-2.14 .92-3.67 2.75-4.58 5.19l-1.83 3.06c-.37 .61 0 1.41 .61 1.59l1.53 .49c.61 .18 1.22-.06 1.59-.55l.86-1.22c1.1-.18 2.2-.73 3.06-1.71c-.12 2.81-2.14 4.28-3.3 5.87c-.98 1.34-.98 2.2-.98 2.26z',
      'M6.65 19.64h14.36v1.83h-14.36z',
      'M14.29 5.77c1.83 1.34 3.06 3.67 3.42 6.84',
    ],
  },
  {
    /*
     * Go has no owner and so no mark: two lines each way of a board, a black
     * stone on one crossing - two rings close enough to read as solid - and a
     * white one on the opposite crossing, the lines stopping at their edges.
     */
    plugin: 'go',
    title: 'Go',
    paths: [
      'M7 12v10M12 7h10M17 2v10M2 17h10',
      'M7 7m-2.65 0a2.65 2.65 0 1 0 5.3 0a2.65 2.65 0 1 0 -5.3 0',
      'M7 7m-1 0a1 1 0 1 0 2 0a1 1 0 1 0 -2 0',
      'M17 17m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0',
    ],
  },
  {
    /* A game, not a service, so nobody's mark: a king - two pieces stacked - seen from the side. */
    plugin: 'checkers',
    title: 'Checkers',
    paths: [
      'M4 8a8 3 0 1 0 16 0a8 3 0 1 0 -16 0',
      'M4 8v4a8 3 0 0 0 16 0v-4',
      'M4 12v4a8 3 0 0 0 16 0v-4',
      'M8.5 8.2l1.5 -1.4l2 1.2l2 -1.2l1.5 1.4',
    ],
  },
  {
    plugin: 'musescore',
    title: 'MuseScore',
    paths: [
      'M4.5 17.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0',
      'M14.5 15.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0',
      'M9.5 17.5V5.5',
      'M19.5 15.5V3.5',
      'M9.5 5.5L19.5 3.5',
      'M9.5 8.5L19.5 6.5',
    ],
  },
];

/** One mark, however its collection spells one. */
function markOf({ from, icon }) {
  if (from === 'simple') {
    const found = simple[icon];
    if (found === undefined) {
      throw new Error(`simple-icons no longer publishes ${icon} — see the note above`);
    }
    return { title: found.title, viewBox: '0 0 24 24', path: found.path, source: found.source, notice: null };
  }

  const found = brands[icon];
  if (found === undefined) {
    throw new Error(`Font Awesome no longer publishes ${icon} — see the note above`);
  }
  /* Font Awesome packs an icon as [width, height, ligatures, unicode, path]. */
  const [width, height, , , path] = found.icon;
  return {
    title: TITLES[found.iconName] ?? found.iconName,
    viewBox: `0 0 ${width} ${height}`,
    path: Array.isArray(path) ? path[0] : path,
    source: `https://fontawesome.com/icons/${found.iconName}?f=brands`,
    notice: ATTRIBUTION,
  };
}

/** Writes one plugin's pair, given something that renders a body per colour. */
function write(plugin, header, viewBox, body) {
  for (const variant of VARIANTS) {
    const svg = `<!--
${header(variant)}
  Regenerate with plugins/icons.mjs; do not hand-edit.
-->
<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="24" height="24" role="img">
${body(variant)}
</svg>
`;
    writeFileSync(`${here}${plugin}/${variant.file}`, svg);
  }
  console.log(`${plugin}/`.padEnd(13) + 'icon.svg + icon-white.svg');
}

for (const entry of BRANDED) {
  const mark = markOf(entry);
  write(
    entry.plugin,
    (variant) =>
      `  The ${mark.title} mark, for ${variant.for}: ${mark.source}\n` +
      `  The trademark remains ${mark.title}'s own, shown here to say what this\n` +
      `  plugin works with.${mark.notice === null ? '' : `\n  ${mark.notice}`}`,
    mark.viewBox,
    (variant) => `  <title>${mark.title}</title>\n  <path fill="${variant.colour}" d="${mark.path}"/>`,
  );
}

for (const drawn of DRAWN) {
  write(
    drawn.plugin,
    (variant) => `  ${drawn.title}, for ${variant.for}. Drawn here, because ${drawn.why ?? 'neither collection publishes its mark'}.`,
    '0 0 24 24',
    (variant) =>
      `  <title>${drawn.title}</title>\n` +
      `  <g fill="none" stroke="${variant.colour}" stroke-width="1.75" ` +
      `stroke-linecap="round" stroke-linejoin="round">\n` +
      drawn.paths.map((path) => `    <path d="${path}"/>`).join('\n') +
      '\n  </g>',
  );
}
