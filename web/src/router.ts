import { useEffect, useState } from "react";

/** The site's pages. Kept in the URL's hash, so any page can be linked to and the static host needs no rewrites. */
export type Route = { page: "map" } | { page: "station"; id: string } | { page: "accuracy" } | { page: "about" };

export function parseRoute(hash: string): Route {
  const [first, second] = hash.replace(/^#\/?/, "").split("/");
  if (first === "station" && second) return { page: "station", id: decodeURIComponent(second) };
  if (first === "accuracy") return { page: "accuracy" };
  if (first === "about") return { page: "about" };
  return { page: "map" };
}

export function href(route: Route): string {
  switch (route.page) {
    case "station":
      return `#/station/${encodeURIComponent(route.id)}`;
    case "map":
      return "#/";
    default:
      return `#/${route.page}`;
  }
}

export function navigate(route: Route) {
  window.location.hash = href(route);
}

/** The current page; a new page starts at the top, like a page load. */
export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const onChange = () => {
      setRoute(parseRoute(window.location.hash));
      window.scrollTo({ top: 0 });
    };
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}
