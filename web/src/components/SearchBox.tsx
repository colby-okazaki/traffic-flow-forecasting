import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Sensor } from "../api";
import { navigate } from "../router";
import { searchSensors } from "../search";
import { DIRECTIONS, placeName, RoadShield, SearchIcon } from "./Brand";

/** Find a detector by freeway, direction or place, and open its page. "/" focuses it from anywhere. */
export function SearchBox({ sensors }: { sensors: Sensor[] }) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const results = useMemo(() => searchSensors(sensors, query), [sensors, query]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (e.key === "/" && !["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName)) {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const choose = (s: Sensor | undefined) => {
    if (!s) return;
    navigate({ page: "station", id: s.id });
    setQuery("");
    setOpen(false);
    input.current?.blur();
  };

  const showList = open && query.trim().length > 0;
  return (
    <div className="search" role="search">
      <span className="search-icon">
        <SearchIcon />
      </span>
      <input
        ref={input}
        className="search-input"
        type="search"
        placeholder="Search a freeway or exit, e.g. 405 Wilshire"
        aria-label="Search freeways and exits"
        role="combobox"
        aria-expanded={showList}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={showList && results[active] ? `${listId}-${active}` : undefined}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setActive((a) => Math.min(a + 1, results.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, 0));
          } else if (e.key === "Enter") {
            choose(results[active]);
          } else if (e.key === "Escape") {
            setQuery("");
            input.current?.blur();
          }
        }}
      />
      {!query && <kbd className="search-key">/</kbd>}
      {showList && (
        <ul className="search-results" id={listId} role="listbox" aria-label="Detectors">
          {results.length === 0 ? (
            <li className="search-empty" role="option" aria-selected={false} aria-disabled>
              No reporting detector matches “{query.trim()}”
            </li>
          ) : (
            results.map((s, i) => (
              <li
                key={s.id}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(s);
                }}
              >
                <RoadShield road={s.road} />
                <span className="result-place">{placeName(s.name)}</span>
                <span className="result-dir">{s.direction ? DIRECTIONS[s.direction] : ""}</span>
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}
