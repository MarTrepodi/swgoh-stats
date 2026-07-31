// The three things an operator has to be told at startup, and the words used to tell them.
//
// Each of these is already documented in the README. That is not the same as being applied: the
// operators who most need the memory section are exactly the ones who will never open it, and the
// only text they reliably read is their own service's log. So the advice is repeated here, where
// it arrives unasked for, before the game update that would otherwise deliver it as an outage.
//
// Two rules shape everything in this file.
//
//   - **Say the numbers.** "You may run out of memory" is ignorable. "This configuration was
//     killed by the kernel in a 512MB container, and completes at 313MB with USE_ITEMS=true" is
//     not, because it tells an operator both what happens and what to type.
//   - **Never fire on a correct configuration.** A warning that appears on a well-configured
//     deployment teaches operators to ignore every warning, including the one that mattered. Each
//     condition below is scoped to the setting that actually affects the data being fetched, and
//     each warning says what makes it stop.
//
// The figures quoted are measured, not estimated. They come from the release image running a full
// fourteen-language cold-start update in a container with a hard limit and no swap, with the peak
// read from the container's own cgroup; `npm run test:memory` reproduces them.

const WIDTH = 92;
const RULE = '='.repeat(WIDTH);

// Every warning here interpolates something an operator configured -- a comlink URL, a data path,
// an error message -- and those have no length limit, so the text is wrapped rather than laid out
// by hand. A banner that a long URL pushes into ragged overhang reads as broken, and a warning
// that reads as broken is a warning that gets ignored.
const wrap = (text, width) => {
  const lines = [];
  let line = '';

  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && `${line} ${word}`.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }

  if (line) lines.push(line);

  return lines;
};

// Warnings are read in a wall of startup logging, next to everything else the service says about
// itself. A rule above and below is the cheapest thing that makes one stop being scenery.
//
// A paragraph given as an array is laid out verbatim, for the handful of places where the spacing
// carries meaning; anything else is a string and gets wrapped.
const indent = (lines) => lines.map(line => `  ${line}`);

const prominent = (title, paragraphs) => [
  '',
  RULE,
  ...indent(wrap(title, WIDTH - 2)),
  RULE,
  ...paragraphs.flatMap(paragraph => ['', ...indent(Array.isArray(paragraph) ? paragraph : wrap(paragraph, WIDTH - 2))]),
  '',
  RULE,
  ''
].join('\n');

// Fired when game data comes from swgoh-comlink on the default fetch path -- neither USE_ITEMS nor
// USE_SEGMENTS set. That path is not merely expensive: measured on the release image it is killed
// by the kernel part way through a 512MB update, which is the failure this whole effort exists to
// prevent. It stays the default because the additive-only rule forbids changing what an existing
// deployment does, so the warning is the only thing standing between that default and the outage.
const comlinkMemoryWarning = (sourceDescription) => prominent(
  'MEMORY WARNING: this configuration was killed by the kernel the last time it was measured',
  [
    `Game data comes from ${sourceDescription} with neither USE_ITEMS nor USE_SEGMENTS set, which ` +
      `fetches the whole game data payload in one piece. Measured on this image running a full ` +
      `cold-start update in a container with a hard 512MB limit and no swap, that fetch is killed ` +
      `by the OOM killer part way through. The container then restarts into the same fetch.`,
    `Set USE_ITEMS=true. The same update completes at a peak of 313MB, with roughly 199MB of ` +
      `headroom, and is also the fastest of the three fetch modes.`,
    `If your swgoh-comlink is too old to support the 'items' parameter on /data, set ` +
      `USE_SEGMENTS=true instead and give the container at least 1GB, where it peaks around 580MB.`,
    `This warning stops as soon as either is set. See "Memory usage" in the README.`
  ]
);

// Fired when localization comes from swgoh-comlink with USE_UNZIP set. The flag remains supported
// and defaulted off; it is the one comlink setting that can breach 512MB on its own during a
// localization update, so an operator who has turned it on should know what it costs.
const unzipWarning = (sourceDescription) => prominent(
  'MEMORY WARNING: USE_UNZIP is unsafe on a memory constrained host',
  [
    `Localization comes from ${sourceDescription} with USE_UNZIP=true, so the bundle arrives as ` +
      `already-unzipped JSON rather than as a base64 zip. That form costs roughly three times the ` +
      `peak memory to receive and decode, and is enough on its own to breach a 512MB limit during ` +
      `a localization update.`,
    `USE_UNZIP is supported and defaults to off. Unset it unless this host has the memory to ` +
      `spare. See "Memory usage" in the README.`
  ]
);

// Fired when /api is answering from the data baked into the image rather than from data the
// service fetched or was given. The bundled data was two game versions stale before anyone
// noticed, because nothing said which data was in use; this is what makes that impossible to miss
// a second time. It names the versions so an operator can compare them against the game, and the
// reason so they know whether to fix their source or simply wait for the first update.
const bundledDataWarning = ({ bundled, languages, source, reason }) => prominent(
  'Serving the data bundled into this image, not data from the configured source',
  [
    `${reason}, so /api is answering from the fallback data shipped inside the image:`,
    bundled.map(([label, version]) => `  ${label.padEnd(14)}${version || 'unversioned'}`),
    languages && languages.length
      ? `Languages available: ${languages.join(', ')}.`
      : `No languages are available, so every stat will be returned by its numeric id.`,
    `Bundled data is a cold-start fallback and is only ever as current as the image. Stats ` +
      `computed from it are wrong wherever the game has changed since it was built.`,
    `It is replaced as soon as an update from ${source} succeeds. If that never happens this ` +
      `warning is the only sign, so check the update errors logged below this one.`
  ]
);

module.exports = { comlinkMemoryWarning, unzipWarning, bundledDataWarning };
