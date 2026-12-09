// The proof-of-concept story. Later stories come from the admin view and live in the database
// (universe, ruleset version, look and dials, see db/schema.sql); this one is fixed in code.
export const seed = {
  id: 'salt-lantern',
  title: 'The Salt Lantern',
  tagline: 'Two salvagers, one drowned city, and a light that should have stayed under the sea.',
  chapters: null, // open-ended; the director can set a length on the desk
  look: 'Modern European adventure comic. Clean confident ink lines, flat painterly colour with soft gradients, '
    + 'teal sea and amber lamplight palette, dramatic cinematic lighting, detailed backgrounds, expressive faces.',
  world: [
    'The Shallows: a warm sea that rose over the old coast three generations ago. Rooftops, bell towers and cranes of the drowned city of Verrow stand out of the water.',
    'People live on stilt-towns and lashed-together barges and trade what divers bring up from below.',
    'The Tidewardens, a harbour guild in grey oilskins, tax every salvage and seize anything "of the old light".',
    'The Salt Lantern: a fist-sized brass lamp crusted in salt that burns cold blue without fuel. When it is lit, drowned things move toward it.',
  ],
  cast: [
    {
      name: 'Mara Venn', role: 'lead',
      look: 'woman in her late twenties, brown skin, short black curly hair under a faded red headscarf, patched ochre diving jacket, brass goggles pushed up on her forehead, coil of rope at the hip',
      nature: 'A free diver. Bold, impatient, generous, hates owing anyone. Acts first.',
    },
    {
      name: 'Odo Pell', role: 'lead',
      look: 'tall thin man in his fifties, pale weathered skin, grey beard in a short braid, round wire spectacles, long dark-green waxed coat with many pockets, a wooden left hand carved with tide tables',
      nature: 'A former Tidewarden archivist turned map-maker. Careful, dry-humoured, knows more about the Lantern than he admits.',
    },
  ],
  backstory: 'Three generations ago the sea took the old coast and the city of Verrow with it. Mara dives its drowned streets for salvage; Odo, who once kept the Tidewardens\' archive, draws her the maps. The Tidewardens claim everything the water holds.',
  objective: 'Find out what the Salt Lantern is for, and keep it out of the Tidewardens\' hands until they do.',
  opening: 'Mara surfaces at dusk beside their small skiff with the Salt Lantern in her net, pulled from the flooded vault of the Verrow customs house. '
    + 'It lights itself in her hands. Out in the dark water something large turns toward the glow, and a Tidewarden patrol cutter rounds the bell tower.',
};
