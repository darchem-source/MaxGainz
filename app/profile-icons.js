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
  {id:"icon6_flex",label:"Flame",svg:'<path stroke="%A%" d="M100 40c12 26 42 42 42 76 0 26-18 44-42 44s-42-18-42-44c0-18 10-30 20-40 2 14 10 20 16 20-4-20-2-40 6-56z"/><path stroke="%T%" d="M100 160c-12 0-20-10-20-22s12-18 20-32c8 14 20 20 20 32s-8 22-20 22z"/>'},   // id kept from the old "Flex" picture so earlier choices still resolve
  {id:"icon7_dumbbell",label:"Dumbbell",svg:'<path stroke="%T%" d="M72 100h56"/><rect stroke="%A%" x="52" y="74" width="20" height="52" rx="6"/><rect stroke="%A%" x="128" y="74" width="20" height="52" rx="6"/><path stroke="%B%" d="M38 88v24M162 88v24"/>'},
  {id:"icon8_chevron",label:"Chevron",svg:'<path stroke="%A%" d="M60 82l40-32 40 32"/><path stroke="%T%" d="M60 116l40-32 40 32"/><path stroke="%B%" d="M60 150l40-32 40 32"/>'},
];
