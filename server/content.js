'use strict';
// SeekOut — original game content (rules, questions, card deck).
// Inspired by the hide-and-seek "transit game" format; all text here is original.

// ---------------------------------------------------------------------------
// Game sizes. Everything that scales lives here.
// ---------------------------------------------------------------------------
const SIZES = {
  small:  { label: 'Small (town / a few miles)',      hideMin: 30,  zoneMi: 0.25, bonusMult: 1, answerMin: 5, photoMin: 10 },
  medium: { label: 'Medium (city / metro)',           hideMin: 60,  zoneMi: 0.5,  bonusMult: 2, answerMin: 5, photoMin: 15 },
  large:  { label: 'Large (region / several counties)', hideMin: 180, zoneMi: 0.5,  bonusMult: 3, answerMin: 5, photoMin: 20 },
};

// ---------------------------------------------------------------------------
// Points of interest used by Matching / Measuring / Tentacles.
// tags are OpenStreetMap Overpass selectors.
// ---------------------------------------------------------------------------
const POI = {
  airport:     { label: 'commercial airport',      sel: ['nwr["aeroway"="aerodrome"]["iata"]'] },
  hospital:    { label: 'hospital',                sel: ['nwr["amenity"="hospital"]'] },
  library:     { label: 'library',                 sel: ['nwr["amenity"="library"]'] },
  museum:      { label: 'museum',                  sel: ['nwr["tourism"="museum"]'] },
  park:        { label: 'park',                    sel: ['nwr["leisure"="park"]["name"]'] },
  golf:        { label: 'golf course',             sel: ['nwr["leisure"="golf_course"]'] },
  zoo:         { label: 'zoo or aquarium',         sel: ['nwr["tourism"="zoo"]', 'nwr["tourism"="aquarium"]'] },
  cinema:      { label: 'movie theater',           sel: ['nwr["amenity"="cinema"]'] },
  stadium:     { label: 'stadium or arena',        sel: ['nwr["leisure"="stadium"]'] },
  station:     { label: 'train or transit station', sel: ['nwr["railway"="station"]', 'nwr["public_transport"="station"]'] },
  peak:        { label: 'named mountain or hilltop', sel: ['node["natural"="peak"]["name"]'] },
  fire:        { label: 'fire station',            sel: ['nwr["amenity"="fire_station"]'] },
  police:      { label: 'police station',          sel: ['nwr["amenity"="police"]'] },
  college:     { label: 'college or university',   sel: ['nwr["amenity"="university"]', 'nwr["amenity"="college"]'] },
  themepark:   { label: 'amusement or theme park', sel: ['nwr["tourism"="theme_park"]'] },
  courthouse:  { label: 'courthouse',              sel: ['nwr["amenity"="courthouse"]'] },
  dam:         { label: 'dam',                     sel: ['nwr["waterway"="dam"]["name"]'] },
  campground:  { label: 'campground',              sel: ['nwr["tourism"="camp_site"]'] },
};

// ---------------------------------------------------------------------------
// Question categories. draw = cards the hider draws, keep = cards they keep.
// Each specific question (category + option) can only be asked once per round.
// ---------------------------------------------------------------------------
const CATEGORIES = {
  matching: {
    label: 'Matching', icon: '🎯', draw: 3, keep: 1,
    blurb: 'Is the hider\u2019s nearest ___ the same one as yours?',
    options: ['airport', 'hospital', 'library', 'museum', 'park', 'golf', 'zoo', 'cinema', 'stadium', 'station', 'peak', 'college', 'courthouse', 'campground'],
    text: (o) => `Is your nearest ${POI[o].label} the same as mine?`,
  },
  measuring: {
    label: 'Measuring', icon: '📏', draw: 3, keep: 1,
    blurb: 'Is the hider closer to or farther from the nearest ___ than you are?',
    options: ['airport', 'hospital', 'library', 'museum', 'park', 'golf', 'zoo', 'cinema', 'stadium', 'station', 'peak', 'fire', 'police', 'college', 'themepark', 'dam'],
    text: (o) => `Compared to me, are you closer to or farther from your nearest ${POI[o].label}?`,
  },
  radar: {
    label: 'Radar', icon: '📡', draw: 2, keep: 1,
    blurb: 'Is the hider within a set distance of you?',
    options: ['0.25', '0.5', '1', '2', '3', '5', '10', '25', '50'],
    text: (o) => `Are you within ${o} ${o === '1' ? 'mile' : 'miles'} of me?`,
  },
  thermometer: {
    label: 'Thermometer', icon: '🌡️', draw: 2, keep: 1,
    blurb: 'Mark a start point, travel at least the distance, then ask: hotter or colder?',
    options: ['0.5', '1', '3', '10'],
    text: (o) => `I\u2019ve traveled at least ${o} mi from where I started. Am I hotter or colder?`,
  },
  tentacles: {
    label: 'Tentacles', icon: '🐙', draw: 4, keep: 2,
    blurb: 'Of all the ___ within a distance of you, which one is the hider closest to?',
    options: ['museum@1', 'library@1', 'park@1', 'cinema@3', 'hospital@3', 'zoo@15', 'college@15', 'stadium@15'],
    text: (o) => { const [p, d] = o.split('@'); return `Of all the ${POI[p].label}s within ${d} mi of me, which one are you closest to?`; },
  },
  photo: {
    label: 'Photo', icon: '📷', draw: 1, keep: 1, photo: true,
    blurb: 'The hider sends a photo of something nearby. At home, a Street View screenshot.',
    options: ['sky', 'tallest', 'sign', 'tree', 'ground', 'water', 'street', 'red', 'storefront', 'high', 'left', 'oldest'],
    text: (o) => PHOTO_PROMPTS[o],
  },
};

const PHOTO_PROMPTS = {
  sky:        'Send a photo straight up at the sky from where you are.',
  tallest:    'Send a photo of the tallest building you can see.',
  sign:       'Send a photo of the nearest street sign, with the name cropped out.',
  tree:       'Send a photo of the nearest tree, trunk to top.',
  ground:     'Send a photo of the ground right at your feet.',
  water:      'Send a photo of any water you can see (or the closest thing to it).',
  street:     'Send a photo looking down the widest street you can see.',
  red:        'Send a photo of the largest red thing you can see.',
  storefront: 'Send a photo of the nearest business entrance, with its name cropped out.',
  high:       'Send a photo of the view from the highest point you can stand on within 100 feet.',
  left:       'Face the direction of your nearest road and send a photo of whatever is to your left.',
  oldest:     'Send a photo of the oldest-looking structure you can see.',
};

// ---------------------------------------------------------------------------
// The hider deck — 100 cards. All text is original.
// type: time | power | curse
// Curses: cost = cards the hider must discard to cast; effect is what the app
// enforces (block questions, hide map, slow travel...) or an honor-system task
// the seekers must mark done.
// ---------------------------------------------------------------------------
const TIME_BONUSES = [
  // [minutes at Small, copies]  — Medium x2, Large x3
  [2, 25], [4, 15], [6, 10], [8, 6], [12, 3],
];

const POWERUPS = [
  { id: 'veto',       name: 'Veto',              copies: 4, text: 'Play instead of answering a question. The seekers get nothing, and you still draw for it.' },
  { id: 'randomize',  name: 'Randomize',         copies: 4, text: 'Play on a question you\u2019ve been asked. It is swapped for a random unasked question from the same category, which you must answer.' },
  { id: 'duplicate',  name: 'Duplicate',         copies: 2, text: 'Becomes a copy of any other card in your hand (time bonuses copy at full value).' },
  { id: 'discard1',   name: 'Discard 1, Draw 2', copies: 4, text: 'Discard one card, then draw two.' },
  { id: 'discard2',   name: 'Discard 2, Draw 3', copies: 4, text: 'Discard two cards, then draw three.' },
  { id: 'expand',     name: 'Bigger Pockets',    copies: 2, text: 'Your hand limit goes up by one for the rest of the round.' },
  { id: 'move',       name: 'Pack Up & Move',    copies: 1, text: 'Pick a new hiding spot. Seekers are frozen (no moving, no questions) for half the hiding period while you relocate. Your old zone is revealed to them.' },
];

// effect keys the engine understands:
//  block:{min}        — seekers can't ask any question for N minutes
//  blockCat:{cat,min} — seekers can't ask that category for N minutes
//  fog:{min}          — seekers' map shading hidden
//  blind:{min}        — seekers can't see each other on the map
//  slow:{min,mult}    — at-home travel takes mult x as long
//  delay:{min}        — your next answer may be delayed this long (your answer timer is extended)
//  freeze:{min}       — seekers may not move (honor in person, enforced at home)
//  task:true          — seekers must complete the text, then tap Done before asking again
//  dice:{per}         — roll a d6; seekers blocked roll*per minutes
const CURSES = [
  { id: 'paper',     name: 'Curse of the Paper Trail',    cost: 1, effect: { task: true },
    text: 'The seekers must write their next question by hand on paper and send a photo of it before it counts.' },
  { id: 'clock',     name: 'Curse of the Stopped Clock',  cost: 2, effect: { block: { min: [10, 15, 20] } },
    text: 'No questions may be asked for 10 / 15 / 20 minutes (Small / Medium / Large).' },
  { id: 'coin',      name: 'Curse of the Coin Toss',      cost: 1, effect: { coin: true },
    text: 'The app flips a coin. Tails: the seekers\u2019 next question is canceled with no answer, and you still draw for it.' },
  { id: 'tourist',   name: 'Curse of the Tourist',        cost: 1, effect: { task: true },
    text: 'Before their next question, the seekers must send a group selfie with a statue, mural or historical marker. At home: a Street View screenshot of one.' },
  { id: 'slowlane',  name: 'Curse of the Slow Lane',      cost: 2, effect: { slow: { min: 30, mult: 2 } },
    text: 'For 30 minutes the seekers may not use interstates or highways. At home, all travel takes twice as long.' },
  { id: 'silent',    name: 'Curse of the Silent Treatment', cost: 1, effect: { task: true, block: { min: [5, 10, 10] } },
    text: 'The seekers may not speak to each other for 10 minutes and can\u2019t ask questions for the first part of it.' },
  { id: 'detour',    name: 'Curse of the Detour',         cost: 2, effect: { task: true },
    text: 'Name any public place within 1 mile of the seekers. They must go there (at home: travel there) before asking again.' },
  { id: 'rightturn', name: 'Curse of the Right Turn',     cost: 1, effect: { task: true },
    text: 'For the next 10 minutes the seekers may only turn right. At home: every move must be under 1 mile.' },
  { id: 'fog',       name: 'Curse of the Fog',            cost: 2, effect: { fog: { min: [10, 15, 20] } },
    text: 'The seekers\u2019 map shading disappears for 10 / 15 / 20 minutes.' },
  { id: 'echo',      name: 'Curse of the Echo',           cost: 1, effect: { delay: { min: 10 } },
    text: 'You may take an extra 10 minutes to answer the next question.' },
  { id: 'dice',      name: 'Curse of the Lucky Roll',     cost: 1, effect: { dice: { per: [2, 3, 5] } },
    text: 'The app rolls a die. The seekers can\u2019t ask questions for the roll \u00d7 2 / 3 / 5 minutes.' },
  { id: 'snack',     name: 'Curse of the Snack Run',      cost: 1, effect: { task: true },
    text: 'The seekers must buy a snack none of them has tried and send a photo of them eating it. At home: answer the trivia card in the app.' },
  { id: 'collector', name: 'Curse of the Collector',      cost: 1, effect: { task: true },
    text: 'Before their next question, the seekers must photograph three different-colored cars (or, at home, find them on Street View).' },
  { id: 'quiet',     name: 'Curse of the Quiet Radar',    cost: 1, effect: { blockCat: { cat: 'radar', min: 30 } },
    text: 'The seekers can\u2019t ask any Radar question for 30 minutes.' },
  { id: 'tied',      name: 'Curse of the Tied Hands',     cost: 2, effect: { pickCat: true },
    text: 'You choose the category of the seekers\u2019 next question.' },
  { id: 'longway',   name: 'Curse of the Long Way Round', cost: 1, effect: { slow: { min: 20, mult: 3 } },
    text: 'For 20 minutes, at-home travel takes three times as long. In person: the seekers must take the slowest reasonable route.' },
  { id: 'riddle',    name: 'Curse of the Riddle',         cost: 1, effect: { riddle: true },
    text: 'The seekers must answer a riddle in the app before they can ask another question.' },
  { id: 'statue',    name: 'Curse of the Statue',         cost: 2, effect: { freeze: { min: [5, 10, 15] } },
    text: 'The seekers may not move for 5 / 10 / 15 minutes.' },
  { id: 'blindspot', name: 'Curse of the Blind Spot',     cost: 1, effect: { blind: { min: 20 } },
    text: 'The seekers can\u2019t see each other on the map for 20 minutes.' },
  { id: 'gamble',    name: 'Curse of the Long Shot',      cost: 2, effect: { task: true },
    text: 'The seekers must sink a shot (paper ball into a cup, bottle into a bin) from 10 feet. Until they do, no questions.' },
];

const RIDDLES = [
  ['What has keys but can\u2019t open locks?', 'piano'],
  ['What gets wetter the more it dries?', 'towel'],
  ['What has a neck but no head?', 'bottle'],
  ['What can travel around the world while staying in a corner?', 'stamp'],
  ['What has hands but can\u2019t clap?', 'clock'],
  ['What goes up but never comes down?', 'age'],
  ['What has many teeth but can\u2019t bite?', 'comb'],
  ['What runs but never walks, has a mouth but never talks?', 'river'],
  ['The more you take, the more you leave behind. What are they?', 'footsteps'],
  ['What can you catch but not throw?', 'cold'],
  ['What has one eye but can\u2019t see?', 'needle'],
  ['What building has the most stories?', 'library'],
];

function buildDeck() {
  const deck = [];
  let n = 0;
  for (const [min, copies] of TIME_BONUSES) for (let i = 0; i < copies; i++) deck.push({ uid: `t${n++}`, type: 'time', base: min });
  for (const p of POWERUPS) for (let i = 0; i < p.copies; i++) deck.push({ uid: `p${n++}`, type: 'power', id: p.id });
  for (const c of CURSES) deck.push({ uid: `c${n++}`, type: 'curse', id: c.id });
  return deck; // 59 time + 21 powerups + 20 curses = 100
}

function cardInfo(card, size) {
  const mult = SIZES[size]?.bonusMult || 1;
  if (card.type === 'time') return { ...card, name: `+${card.base * mult} min`, minutes: card.base * mult, text: `Time bonus. Adds ${card.base * mult} minutes to your score if it\u2019s in your hand when you\u2019re found.` };
  if (card.type === 'power') { const p = POWERUPS.find((x) => x.id === card.id); return { ...card, name: p.name, text: p.text }; }
  const c = CURSES.find((x) => x.id === card.id);
  return { ...card, name: c.name, text: c.text, cost: c.cost };
}

const RULES = [
  'One player (or team) hides; everyone else seeks. Pick In person (live GPS, real photos) or At home (move by tapping the map, Street View for photos).',
  'Hiding period: the hider gets a head start. When it ends, their hiding zone is locked: a circle around where they are, which they may not leave.',
  'Seekers ask one question at a time. The app answers automatically from the hider\u2019s real (or virtual) location, so answers are always honest. Photo questions are answered by the hider.',
  'Every question makes the hider draw cards: draw several, keep some. Hand limit is 6.',
  'Time bonus cards add minutes to the hider\u2019s score. Powerups bend the rules. Curses slow the seekers down; casting one costs discards.',
  'Each specific question can only be asked once per round.',
  'When a seeker enters the hiding zone the endgame starts: the hider is frozen. In person the seekers must spot the hider; at home they must tap within 300 feet of the exact spot.',
  'Score = time from the end of the hiding period until found, plus time bonuses in hand. Swap roles and compare. Longest time wins.',
];

module.exports = { SIZES, POI, CATEGORIES, PHOTO_PROMPTS, POWERUPS, CURSES, RIDDLES, TIME_BONUSES, RULES, buildDeck, cardInfo };
