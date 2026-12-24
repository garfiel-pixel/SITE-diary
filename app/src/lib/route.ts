/* Hash router for Pave-Con Site Diary.
   Single source of truth for the current screen:
     #/                       home
     #/report/:reportId       diary editor (one report per id)
     #/date/YYYY-MM-DD        day landing (reports for that date + New report)
     #/report/YYYY-MM-DD      legacy date link — resolved to the id route when
                              exactly one report exists, otherwise to the date
                              landing. Old bookmarks and PWA shortcuts keep
                              working.
     #/register               stock register home
     #/register/item/:itemId/:locationId
                              one stock item at one location
     #/register/variance      variance report (posted counts)
     #/recovery               handover pack, Safe Mode diagnostics, backup/restore
     #/overview               dashboard: needs attention, order list, today
     #/cloud                  sync & team: invite sign-in, outbox, exceptions,
                              receipts
     #/admin                  team & admin (owner only): invite codes, people,
                              audit log, balance rebuild
   location.hash is the only route state; browser Back/Forward, refresh and
   deep links all work. */

import { flushNow } from "./autosave";

export type Screen =
  | "home"
  | "report"
  | "date"
  | "legacy"
  | "register"
  | "item"
  | "variance"
  | "recovery"
  | "overview"
  | "cloud"
  | "admin";

export interface HomeRoute {
  screen: "home";
}

export interface ReportRoute {
  screen: "report";
  id: string;
}

export interface DateRoute {
  screen: "date";
  date: string;
}

/** Legacy #/report/YYYY-MM-DD waiting to resolve against Dexie. */
export interface LegacyRoute {
  screen: "legacy";
  date: string;
}

export interface RegisterRoute {
  screen: "register";
}

export interface ItemRoute {
  screen: "item";
  itemId: string;
  locationId: string;
}

export interface VarianceRoute {
  screen: "variance";
}export interface RecoveryRoute {
  screen: "recovery";
}

export interface OverviewRoute {
  screen: "overview";
}

export interface CloudRoute {
  screen: "cloud";
}

export interface AdminRoute {
  screen: "admin";
}

export type Route =
  | HomeRoute
  | ReportRoute
  | DateRoute
  | LegacyRoute
  | RegisterRoute
  | ItemRoute
  | VarianceRoute
  | RecoveryRoute
  | OverviewRoute
  | CloudRoute
  | AdminRoute;

const RE_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const RE_ID = /^[A-Za-z0-9._~-]+$/;
const RE_LEGACY = /^\/report\/([0-9]{4}-[0-9]{2}-[0-9]{2})$/;
const RE_REPORT = /^\/report\/([^/]+)$/;
const RE_DAY = /^\/date\/([0-9]{4}-[0-9]{2}-[0-9]{2})$/;
const RE_REGISTER = /^\/register$/;
const RE_REGISTER_VARIANCE = /^\/register\/variance$/;
const RE_RECOVERY = /^\/recovery$/;
const RE_REGISTER_ITEM = /^\/register\/item\/([^/]+)\/([^/]+)$/;
const RE_OVERVIEW = /^\/overview$/;
const RE_CLOUD = /^\/cloud$/;
const RE_ADMIN = /^\/admin$/;

function validDate(s: string): s is string {
  if (!RE_DATE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d!));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m! - 1 &&
    date.getUTCDate() === d
  );
}

function parseHash(hash: string): Route {
  const trimmed = hash.startsWith("#") ? hash.slice(1) : hash;
  if (trimmed === "" || trimmed === "/" || trimmed === "/home") {
    return { screen: "home" };
  }
  if (RE_OVERVIEW.test(trimmed)) return { screen: "overview" };
  if (RE_CLOUD.test(trimmed)) return { screen: "cloud" };
  if (RE_ADMIN.test(trimmed)) return { screen: "admin" };
  if (RE_REGISTER.test(trimmed)) return { screen: "register" };
  if (RE_REGISTER_VARIANCE.test(trimmed)) return { screen: "variance" };
  if (RE_RECOVERY.test(trimmed)) return { screen: "recovery" };
  const regItem = RE_REGISTER_ITEM.exec(trimmed);
  if (regItem && RE_ID.test(regItem[1]!) && RE_ID.test(regItem[2]!)) {
    return { screen: "item", itemId: regItem[1]!, locationId: regItem[2]! };
  }
  const legacy = RE_LEGACY.exec(trimmed);
  if (legacy && validDate(legacy[1]!)) {
    return { screen: "legacy", date: legacy[1]! };
  }
  const day = RE_DAY.exec(trimmed);
  if (day && validDate(day[1]!)) {
    return { screen: "date", date: day[1]! };
  }
  const report = RE_REPORT.exec(trimmed);
  if (report && RE_ID.test(report[1]!) && !validDate(report[1]!)) {
    return { screen: "report", id: report[1]! };
  }
  return { screen: "home" };
}

export function currentRoute(): Route {
  return parseHash(location.hash);
}

/** Tell useRoute() about a history change made with pushState/replaceState
 *  (those calls do not fire hashchange themselves). */
function notifyRoute() {
  window.dispatchEvent(new Event("hashchange"));
}

/** Flush the diary's pending 400 ms autosave before leaving the editor. */
function flushBeforeNavigate() {
  void flushNow();
}

export function openReport(id: string): void {
  if (!id || !RE_ID.test(id)) return;
  flushBeforeNavigate();
  const hash = `#/report/${id}`;
  if (location.hash === hash) return;
  history.pushState({ fromHome: true }, "", hash);
  notifyRoute();
}

export function openDateLanding(date: string): void {
  if (!validDate(date)) return;
  flushBeforeNavigate();
  const hash = `#/date/${date}`;
  if (location.hash === hash) return;
  history.pushState({ fromHome: true }, "", hash);
  notifyRoute();
}

/** Replace the current entry (used by the legacy resolver). */
export function replaceWithReport(id: string): void {
  if (!id || !RE_ID.test(id)) return;
  history.replaceState(history.state, "", `#/report/${id}`);
  notifyRoute();
}

export function replaceWithDateLanding(date: string): void {
  if (!validDate(date)) return;
  history.replaceState(history.state, "", `#/date/${date}`);
  notifyRoute();
}

export function openRegister(): void {
  flushBeforeNavigate();
  if (location.hash === "#/register") return;
  history.pushState({ fromHome: true }, "", "#/register");
  notifyRoute();
}

export function openRegisterItem(itemId: string, locationId: string): void {
  if (!RE_ID.test(itemId) || !RE_ID.test(locationId)) return;
  flushBeforeNavigate();
  const hash = `#/register/item/${itemId}/${locationId}`;
  if (location.hash === hash) return;
  history.pushState({ fromRegister: true }, "", hash);
  notifyRoute();
}

export function openOverview(): void {
  flushBeforeNavigate();
  if (location.hash === "#/overview") return;
  history.pushState({ fromHome: true }, "", "#/overview");
  notifyRoute();
}

export function openVarianceReport(): void {
  flushBeforeNavigate();
  if (location.hash === "#/register/variance") return;
  history.pushState({ fromRegister: true }, "", "#/register/variance");
  notifyRoute();
}

export function openRecovery(): void {
  flushBeforeNavigate();
  if (location.hash === "#/recovery") return;
  history.pushState({ fromRegister: true }, "", "#/recovery");
  notifyRoute();
}

export function openCloud(): void {
  flushBeforeNavigate();
  if (location.hash === "#/cloud") return;
  history.pushState({ fromRegister: true }, "", "#/cloud");
  notifyRoute();
}

export function openAdmin(): void {
  flushBeforeNavigate();
  if (location.hash === "#/admin") return;
  history.pushState({ fromCloud: true }, "", "#/admin");
  notifyRoute();
}

/** "← Register" from an item: use Back when the item was opened from the
 *  register, otherwise replace the deep link with the register route. */
export function goRegister(): void {
  flushBeforeNavigate();
  if (history.state && history.state.fromRegister) {
    history.back();
    return;
  }
  if (location.hash === "#/register") return;
  history.pushState(null, "", "#/register");
  notifyRoute();
}

export function goHome(): void {
  flushBeforeNavigate();
  if (currentRoute().screen === "home") return;
  history.pushState(null, "", "#/");
  notifyRoute();
}

/** "← All reports": use the browser's own Back when the screen was opened
 *  from inside the app, otherwise replace the deep link with the home route. */
export function goAllReports(): void {
  flushBeforeNavigate();
  if (history.state && history.state.fromHome) {
    history.back();
    return;
  }
  history.pushState(null, "", "#/");
  notifyRoute();
}

export function hasHomeHistoryEntry(): boolean {
  const r = currentRoute();
  return r.screen === "home";
}

/* ---- sheet history marker ------------------------------------------- */

const SHEET_MARKER = "__siteDiarySheet";

function createSheetEntry(): object {
  return { [SHEET_MARKER]: true };
}

export function pushSheetHistory(): void {
  history.pushState(createSheetEntry(), "", location.href);
}

export function isSheetHistoryEntry(state: unknown): state is object {
  return (
    state !== null &&
    typeof state === "object" &&
    !Array.isArray(state) &&
    (state as Record<string, unknown>)[SHEET_MARKER] === true
  );
}

/* ---- React hook ------------------------------------------------------- */

import { useEffect, useState } from "react";

function sameRoute(a: Route, b: Route): boolean {
  if (a.screen !== b.screen) return false;
  if (a.screen === "report" && b.screen === "report") return a.id === b.id;
  if (a.screen === "date" && b.screen === "date") return a.date === b.date;
  if (a.screen === "legacy" && b.screen === "legacy") return a.date === b.date;
  if (a.screen === "item" && b.screen === "item") {
    return a.itemId === b.itemId && a.locationId === b.locationId;
  }
  return true;
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(currentRoute());
  useEffect(() => {
    const handler = () =>
      setRoute((prev) => {
        const next = currentRoute();
        return sameRoute(prev, next) ? prev : next;
      });
    window.addEventListener("hashchange", handler);
    window.addEventListener("popstate", handler);
    return () => {
      window.removeEventListener("hashchange", handler);
      window.removeEventListener("popstate", handler);
    };
  }, []);
  return route;
}
