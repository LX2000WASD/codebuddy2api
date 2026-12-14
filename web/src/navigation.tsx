import { lazy, type ComponentType } from "react";
import type { MessageKey } from "./i18n";
import type { IconName } from "./ui";

export type Destination = {
  path: string;
  section?: string;
  label: MessageKey;
  icon: IconName;
  component: ComponentType;
  legacy?: string;
};

// The sidebar, palette and route resolver share one list. The query-based URLs are
// public bookmarks, not a reason to require a second navigation step in the UI.
export const navGroups: { label: MessageKey; pages: Destination[] }[] = [
  {
    label: "nav.groupRun",
    pages: [
      {
        path: "",
        label: "nav.overview",
        icon: "grid",
        component: lazy(() => import("./pages/Dashboard").then((m) => ({ default: m.Dashboard }))),
      },
      {
        path: "requests",
        legacy: "logs",
        label: "nav.logs",
        icon: "logs",
        component: lazy(() => import("./pages/Logs").then((m) => ({ default: m.Logs }))),
      },
      {
        path: "usage",
        legacy: "trends",
        label: "nav.trends",
        icon: "chart",
        component: lazy(() => import("./pages/Trends").then((m) => ({ default: m.Trends }))),
      },
      {
        path: "usage",
        section: "credits",
        legacy: "credits",
        label: "nav.credits",
        icon: "coin",
        component: lazy(() => import("./pages/Credits").then((m) => ({ default: m.Credits }))),
      },
    ],
  },
  {
    label: "nav.groupGateway",
    pages: [
      {
        path: "routing",
        section: "credentials",
        legacy: "credentials",
        label: "nav.accounts",
        icon: "account",
        component: lazy(() =>
          import("./pages/Credentials").then((m) => ({ default: m.Credentials })),
        ),
      },
      {
        path: "routing",
        legacy: "models",
        label: "nav.models",
        icon: "model",
        component: lazy(() => import("./pages/Models").then((m) => ({ default: m.Models }))),
      },
      {
        path: "keys",
        label: "nav.keys",
        icon: "key",
        component: lazy(() => import("./pages/Keys").then((m) => ({ default: m.Keys }))),
      },
      {
        path: "media",
        label: "nav.media",
        icon: "image",
        component: lazy(() => import("./pages/Media").then((m) => ({ default: m.Media }))),
      },
    ],
  },
  {
    label: "nav.system",
    pages: [
      {
        path: "system",
        section: "alerts",
        legacy: "alerts",
        label: "nav.alerts",
        icon: "bell",
        component: lazy(() => import("./pages/Alerts").then((m) => ({ default: m.Alerts }))),
      },
      {
        path: "system",
        section: "diagnostics",
        legacy: "diagnostics",
        label: "nav.diagnostics",
        icon: "pulse",
        component: lazy(() =>
          import("./pages/Diagnostics").then((m) => ({ default: m.Diagnostics })),
        ),
      },
      {
        path: "system",
        section: "storage",
        legacy: "storage",
        label: "nav.storage",
        icon: "database",
        component: lazy(() => import("./pages/Storage").then((m) => ({ default: m.Storage }))),
      },
      {
        path: "system",
        legacy: "settings",
        label: "nav.settings",
        icon: "settings",
        component: lazy(() => import("./pages/Settings").then((m) => ({ default: m.Settings }))),
      },
      {
        path: "updates",
        label: "nav.updates",
        icon: "up",
        component: lazy(() => import("./pages/Updates").then((m) => ({ default: m.Updates }))),
      },
    ],
  },
];

const pages = navGroups.flatMap((group) => group.pages);

export function destinationFor(path: string, section: string | null) {
  return (
    (section && pages.find((page) => page.path === path && page.section === section)) ||
    pages.find((page) => page.path === path && !page.section)
  );
}

export function pageTarget(page: Destination) {
  const path = page.path ? `/dashboard/${page.path}` : "/dashboard";
  return page.section ? `${path}?section=${page.section}` : path;
}

export function legacyTarget(segment: string, search: string) {
  const page = pages.find((candidate) => candidate.legacy === segment);
  if (!page) return null;
  const params = new URLSearchParams(search);
  params.delete("section");
  const rest = params.toString();
  return pageTarget(page) + (rest ? (page.section ? "&" : "?") + rest : "");
}
