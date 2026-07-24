// Shared primary-navigation config — consumed by the sidebar (src/sidebar.js)
// and quick-find page destinations (src/topbar.js). Each entry: hash, route
// (matches the router segment + documentElement.dataset.page for the active
// state), label, optional `pro` flag (renders a PRO badge), and an inline
// lucide-style icon for the collapsed rail. Named single-line exports — bundler.

const ic = (p) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${/* safe: fixed path fragments from PAGES below */ p}</svg>`;

export const PAGES = [
  { hash: "#/home", route: "home", label: "Home", icon: ic(`<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/><path d="M10 20v-6h4v6"/>`) },
  { hash: "#/markets", route: "markets", label: "Markets", icon: ic(`<path d="M3 5h18M3 12h18M3 19h12"/>`) },
  { hash: "#/radar", route: "radar", label: "Grain Radar", icon: ic(`<path d="M12 12 19 5"/><path d="M12 3a9 9 0 1 0 9 9"/><path d="M12 7.5a4.5 4.5 0 1 0 4.5 4.5"/>`) },
  { hash: "#/screener", route: "screener", label: "Screener", pro: true, icon: ic(`<path d="M3 4h18l-7 8v6l-4 2v-8z"/>`) },
  { hash: "#/positioning", route: "positioning", label: "Positioning", pro: true, icon: ic(`<path d="M3 17l6-6 4 4 8-8"/><path d="M17 7h4v4"/>`) },
  { hash: "#/snd", route: "snd", label: "S&D", pro: true, icon: ic(`<path d="M6 3h9l4 4v14H6z"/><path d="M15 3v4h4"/><path d="M9 12h7M9 16h5"/>`) },
  { hash: "#/news", route: "news", label: "News & Calendar", icon: ic(`<path d="M4 5h13v14H4z"/><path d="M17 8h3v11H6"/><path d="M7 9h7M7 12h7M7 15h4"/>`) },
  { hash: "#/weather", route: "weather", label: "Weather & Crops", icon: ic(`<path d="M7 18a4 4 0 0 1 0-8 5 5 0 0 1 9.6-1.6A3.5 3.5 0 0 1 18.5 18Z"/>`) },
  { hash: "#/tools", route: "tools", label: "Tools", pro: true, icon: ic(`<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 7h6M8 12h.01M12 12h.01M16 12h.01M8 16h.01M12 16h.01M16 16h.01"/>`) },
  { hash: "#/myspace", route: "myspace", label: "My Space", pro: true, icon: ic(`<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>`) },
];
