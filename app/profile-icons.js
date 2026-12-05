// app/profile-icons.js — the profile picture choices (data only).
//
// Each icon is the inner markup of a 200 x 200 line drawing. %A%, %B% and %T% stand for the
// active theme's accent, second accent and text colour; index.html fills them in and adds the
// tile behind (see _profileIconSrc), so the pictures follow the colour theme.
//
// Data only. Listed in LAZY_CANDIDATES and LOAD_AS_FILES (tools/bundle.py) and precached by
// sw.js: the page loads this file at run time (step B in docs/architecture.md).
const PROFILE_ICONS = [
  {id:"icon1_peak",label:"Peak",svg:'<path stroke="%A%" d="M38 142L82 70l24 38 16-22 40 56z"/><path stroke="%T%" d="M70 90l12 8 12-8"/><circle stroke="%B%" cx="142" cy="60" r="9"/>'},
  {id:"icon2_hex",label:"Hex",svg:'<path stroke="%A%" d="M100 42l50 29v58l-50 29-50-29V71z"/><path stroke="%T%" d="M100 100v58M100 100L50 71M100 100l50-29"/>'},
  {id:"icon3_bolt",label:"Bolt",svg:'<path stroke="%A%" d="M110 38L62 108h34l-8 54 50-72h-34z"/>'},
  {id:"icon4_burst",label:"Burst",svg:'<circle stroke="%A%" cx="100" cy="100" r="22"/><path stroke="%T%" d="M100 44v18M100 138v18M44 100h18M138 100h18"/><path stroke="%B%" d="M126.9 73.1l12.7-12.7M60.4 139.6l12.7-12.7M73.1 73.1L60.4 60.4M139.6 139.6l-12.7-12.7"/>'},
  {id:"icon5_kettlebell",label:"Kettlebell",svg:'<path stroke="%T%" d="M80 88C70 50 130 50 120 88"/><circle stroke="%A%" cx="100" cy="120" r="36"/><path stroke="%B%" d="M88 120h24"/>'},
  {id:"icon6_flex",label:"Flex",svg:'<path stroke="%A%" d="M128 144H46v-32h26c8-20 34-26 48-10l-8-28M128 144c22 0 30-20 22-38l-12-36"/><circle stroke="%A%" cx="124" cy="58" r="15"/><path stroke="%T%" d="M84 114c8-8 20-8 28 0"/>'},
  {id:"icon7_dumbbell",label:"Dumbbell",svg:'<path stroke="%T%" d="M72 100h56"/><rect stroke="%A%" x="52" y="74" width="20" height="52" rx="6"/><rect stroke="%A%" x="128" y="74" width="20" height="52" rx="6"/><path stroke="%B%" d="M38 88v24M162 88v24"/>'},
  {id:"icon8_chevron",label:"Chevron",svg:'<path stroke="%A%" d="M60 82l40-32 40 32"/><path stroke="%T%" d="M60 116l40-32 40 32"/><path stroke="%B%" d="M60 150l40-32 40 32"/>'},
];
