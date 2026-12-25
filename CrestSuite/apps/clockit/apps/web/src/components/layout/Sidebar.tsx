import { NavLink } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../api/client";
import { AccountMenu } from "./AccountMenu";
import { useI18n } from "../../i18n";

interface MenuItem {
  id: string;
  label: string;
  icon: string;
  to: string;
  section: string | null;
  hasSubmenu?: boolean;
}

const FALLBACK_ITEMS: MenuItem[] = [
  { id: "timesheet", label: "Timesheet", icon: "📅", to: "/timesheet", section: null },
  { id: "tracker", label: "Time Tracker", icon: "⏱️", to: "/tracker", section: null },
  { id: "calendar", label: "Calendar", icon: "🗓️", to: "/calendar", section: null },
  { id: "dashboard", label: "Dashboard", icon: "📊", to: "/dashboard", section: "ANALYZE" },
  { id: "reports", label: "Reports", icon: "📈", to: "/reports", section: "ANALYZE", hasSubmenu: true },
  { id: "projects", label: "Projects", icon: "📁", to: "/projects", section: "MANAGE" },
  { id: "team", label: "Team", icon: "👥", to: "/team", section: "MANAGE" },
];

interface SidebarProps {
  collapsed: boolean;
  onToggle: () => void;
}

export function Sidebar({ collapsed, onToggle }: SidebarProps) {
  const { t } = useI18n();
  // REQ-NAV-B01: role-based navigation items from the backend
  const { data } = useQuery({
    queryKey: ["navigation-menu"],
    queryFn: async () => (await api.get("/navigation/menu")).data,
  });
  const items: MenuItem[] = data?.items ?? FALLBACK_ITEMS;
  const ungrouped = items.filter((i) => !i.section);
  const sections = ["ANALYZE", "MANAGE"];

  // Visible toggle text; falls back to English if the key is not translated yet
  const collapseKey = "sidebar.collapse";
  const translatedCollapse = t(collapseKey);
  const collapseText = translatedCollapse === collapseKey ? "Collapse" : translatedCollapse;

  return (
    <aside
      className={`${
        collapsed ? "w-14" : "w-56"
      } bg-white dark:bg-slate-800 border-r border-slate-200 dark:border-slate-700 flex flex-col flex-shrink-0 transition-[width] duration-200 ease-in-out motion-reduce:transition-none overflow-hidden`}
      aria-label="Sidebar navigation"
    >
      {/* Navigation */}
      <nav className="min-h-0 flex-1 p-2 space-y-1 overflow-y-auto overflow-x-hidden">
        {ungrouped.map((item) => (
          <NavItem key={item.id} {...item} collapsed={collapsed} />
        ))}

        {sections.map((section) => {
          const sectionItems = items.filter((i) => i.section === section);
          if (sectionItems.length === 0) return null;
          return (
            <div key={section} className="space-y-1">
              {/* Section label hidden when collapsed; a thin divider keeps visual rhythm */}
              {collapsed ? (
                <div className="mx-2 my-3 border-t border-slate-200 dark:border-slate-700" />
              ) : (
                <div className="flex items-center gap-2 pt-4 pb-1 px-3 text-[11px] font-semibold tracking-wider text-slate-400 dark:text-slate-500 uppercase whitespace-nowrap">
                  {t(`section.${section.toLowerCase()}`)}
                  <span className="h-px flex-1 bg-slate-200 dark:bg-slate-700" />
                </div>
              )}
              {sectionItems.map((item) => (
                <NavItem key={item.id} {...item} collapsed={collapsed} />
              ))}
            </div>
          );
        })}
      </nav>

      {/* User section */}
      <AccountMenu collapsed={collapsed} />

      {/* Collapse / expand toggle, pinned to the bottom */}
      <div className="shrink-0 border-t border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/40 p-2">
        <button
          type="button"
          onClick={onToggle}
          title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!collapsed}
          className={`group flex w-full items-center gap-3 rounded-lg py-1 text-sm text-slate-600 transition-colors hover:text-indigo-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-slate-400 dark:hover:text-indigo-300 ${
            collapsed ? "justify-center px-0" : "px-2"
          }`}
        >
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white text-indigo-600 shadow-sm ring-1 ring-slate-200 transition-colors group-hover:bg-indigo-600 group-hover:text-white group-hover:ring-indigo-600 dark:bg-slate-800 dark:text-indigo-300 dark:ring-slate-600 dark:group-hover:bg-indigo-500 dark:group-hover:text-white">
            {/* Panel icon: the filled strip shows whether the sidebar is open */}
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true" className="h-4 w-4">
              <rect x="2.5" y="3.5" width="15" height="13" rx="2.5" />
              <path d="M7.5 3.5v13" />
              {!collapsed && <path d="M4.5 7h1M4.5 10h1" strokeLinecap="round" />}
            </svg>
          </span>
          {!collapsed && <span className="whitespace-nowrap font-medium">{collapseText}</span>}
        </button>
      </div>
    </aside>
  );
}

function NavItem({ id, to, icon, label, collapsed }: MenuItem & { collapsed: boolean }) {
  const { t, lang } = useI18n();
  // B8: translate known nav items by id; fall back to the server-provided label
  const translated = lang === "en" ? label : t(`nav.${id}`);
  const text = translated === `nav.${id}` ? label : translated;
  return (
    <NavLink
      to={to}
      title={collapsed ? text : undefined}
      className={({ isActive }) =>
        `group relative flex items-center gap-3 py-2 rounded-lg text-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500 ${
          collapsed ? "justify-center px-0" : "px-3"
        } ${
          isActive
            ? "bg-indigo-50 text-indigo-700 font-semibold dark:bg-indigo-950 dark:text-indigo-300 before:absolute before:left-0 before:inset-y-1.5 before:w-1 before:rounded-r-full before:bg-indigo-600 dark:before:bg-indigo-400"
            : "text-slate-700 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-700 dark:hover:text-white"
        }`
      }
    >
      <span className="flex w-5 justify-center text-base leading-none shrink-0">{icon}</span>
      {!collapsed && (
        <>
          <span className="flex-1 whitespace-nowrap">{text}</span>
        </>
      )}
    </NavLink>
  );
}
