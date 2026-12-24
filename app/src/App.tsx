/* App shell: black header band, diary screen, black footer band,
   PWA update prompt, settings, activation gate, dev /icons route. */
import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { CONFIG } from "./config";
import { getSetting, setSetting, reportsForDate } from "./db";
import { bootRecovery } from "./db";
import { seedIfNeeded } from "./seed";
import { seedRegisterIfNeeded } from "./register/seed";
import { startSync } from "./sync";
import { ActivationGate } from "./components/ActivationGate";
import { Home } from "./Home";

/* Route screens are code-split: Home is the only screen in the initial
   bundle; every other screen loads its own chunk on first visit. The service
   worker precaches those chunks, so they are still available offline. */
const RegisterHome = lazy(() =>
  import("./register/RegisterHome").then((m) => ({ default: m.RegisterHome }))
);
const ItemDetail = lazy(() =>
  import("./register/ItemDetail").then((m) => ({ default: m.ItemDetail }))
);
const VarianceReport = lazy(() =>
  import("./register/VarianceReport").then((m) => ({ default: m.VarianceReport }))
);
const RecoveryScreen = lazy(() =>
  import("./register/RecoveryScreen").then((m) => ({ default: m.RecoveryScreen }))
);
const Overview = lazy(() =>
  import("./dashboard/Overview").then((m) => ({ default: m.Overview }))
);
const CloudScreen = lazy(() =>
  import("./cloud/CloudScreen").then((m) => ({ default: m.CloudScreen }))
);
const AdminScreen = lazy(() =>
  import("./cloud/AdminScreen").then((m) => ({ default: m.AdminScreen }))
);
const DiaryScreen = lazy(() =>
  import("./diary/DiaryScreen").then((m) => ({ default: m.DiaryScreen }))
);
const DateLanding = lazy(() =>
  import("./diary/DateLanding").then((m) => ({ default: m.DateLanding }))
);

/* Rendered inside the Suspense boundary next to the route screen: runs once
   the screen chunk has resolved, so focus can move to its heading. */
function ScreenReady({ onReady }: { onReady: () => void }) {
  useEffect(() => {
    onReady();
  }, [onReady]);
  return null;
}
import { SheetWrap } from "./components/SheetWrap";
import { UndoSnackbar } from "./components/UndoSnackbar";
import { OwnerCredit } from "./components/OwnerCredit";
import { useUndo } from "./components/undo";
import { Icon, ALL_ICONS } from "./icons";
import { useRoute, replaceWithReport, replaceWithDateLanding } from "./lib/route";
import { readPreV3Backup, downloadPreV3Backup } from "./lib/backup";
import { fmtFull } from "./lib/format";
import { flushNow } from "./lib/autosave";

/* ---- logo img: supplied JPG, unmodified, from /public (preloaded) ---- */
const logoUrl = "/brand/logo.jpg";

function LogoImage({ width = 120 }: { width?: number }) {
  return (
    <div
      role="img"
      aria-label={`${CONFIG.company} — ${CONFIG.tagline} logo`}
      style={{
        width,
        height: Math.round((width * 816) / 1308),
        backgroundImage: `url("${logoUrl}")`,
        backgroundSize: "contain",
        backgroundRepeat: "no-repeat",
        backgroundPosition: "center",
      }}
    />
  );
}

/* ---- boot: recovery, seed, mock-upload listeners --------------------------
   Called by main.tsx after the pre-v3 backup has run, so Dexie never opens
   the database before the backup copy exists. */
export async function bootApp(): Promise<void> {
  await bootRecovery();
  await seedIfNeeded();
  if (CONFIG.features.register) await seedRegisterIfNeeded();
  startSync();
}

/* ---- service worker (prod only): prompt the user, never auto-reload ------- */
let showUpdateRequested: (() => void) | null = null;
let applyUpdateRequested: (() => void) | null = null;

function useServiceWorker() {
  useEffect(() => {
    if (!import.meta.env.PROD || navigator.serviceWorker == null) return;
    let cleanup: (() => void) | undefined;
    void import("workbox-window").then(({ Workbox }) => {
      const w = new Workbox("/sw.js");
      const waiting = () => showUpdateRequested?.();
      // Only reload when the user asked to apply the update.
      const controlling = () => location.reload();
      w.addEventListener("waiting", waiting);
      w.addEventListener("controlling", controlling);
      applyUpdateRequested = () => void w.messageSkipWaiting();

      // Check for a fresh build on every boot and when the tab is reopened.
      // Browsers otherwise throttle update checks for up to 24 hours, leaving
      // a page paired with old chunks (the “Failed to fetch … module” case).
      let lastCheck = 0;
      const checkUpdate = () => {
        if (!navigator.onLine || document.visibilityState !== "visible") return;
        if (Date.now() - lastCheck < 15 * 60_000) return;
        lastCheck = Date.now();
        void w.update();
      };
      void w
        .register()
        .then(checkUpdate)
        .catch(() => {
          /* offline boot: the current cache still serves the app */
        });
      document.addEventListener("visibilitychange", checkUpdate);

      cleanup = () => {
        w.removeEventListener("waiting", waiting);
        w.removeEventListener("controlling", controlling);
        document.removeEventListener("visibilitychange", checkUpdate);
        applyUpdateRequested = null;
      };
    });
    return () => cleanup?.();
  }, []);
}

/* ---- connection banner: offline notice + one-tap reload on reconnect ------- */
function useConnectionPrompt() {
  const [online, setOnline] = useState(navigator.onLine);
  const [reconnected, setReconnected] = useState(false);
  useEffect(() => {
    const goOnline = () => {
      setOnline(true);
      setReconnected(true);
    };
    const goOffline = () => {
      setOnline(false);
      setReconnected(false);
    };
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);
  return { online, reconnected, dismiss: () => setReconnected(false) };
}

export function AppRoot() {
  useServiceWorker();
  const [updateReady, setUpdateReady] = useState(false);
  useEffect(() => {
    showUpdateRequested = () => setUpdateReady(true);
    return () => {
      showUpdateRequested = null;
    };
  }, []);

  const activation = useLiveQuery(
    async () =>
      (await getSetting<string | null>(CONFIG.activation.storeKey)) ?? "off",
    [],
    "loading"
  );

  if (activation === "loading") return null; // settings still loading
  if (activation !== "on") return <ActivationGate />;
  return <MainShell updateReady={updateReady} clearUpdate={() => setUpdateReady(false)} />;
}

/* ---- main shell ------------------------------------------------------------ */

function MainShell({
  updateReady,
  clearUpdate,
}: {
  updateReady: boolean;
  clearUpdate: () => void;
}) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [updateMsg, setUpdateMsg] = useState(!!updateReady);
  const headerRef = useRef<HTMLElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const route = useRoute();
  const undo = useUndo();
  const connection = useConnectionPrompt();

  const focusHeading = useCallback(() => {
    const main = mainRef.current;
    const headings = main?.querySelectorAll<HTMLElement>("[data-screen-heading]");
    const heading = headings?.length
      ? headings[headings.length - 1]
      : main?.querySelector<HTMLElement>("h2");
    (heading ?? main)?.focus();
  }, []);
  /* A lazy screen resolves after the route effect ran: move focus to its
     heading only when focus is still on main/body (never steal it). */
  const refocusHeading = useCallback(() => {
    const active = document.activeElement;
    if (active && active !== document.body && active !== mainRef.current) return;
    focusHeading();
  }, [focusHeading]);
  const routeKey =
    route.screen === "report"
      ? `report:${route.id}`
      : route.screen === "date"
        ? `date:${route.date}`
        : route.screen === "item"
          ? `item:${route.itemId}:${route.locationId}`
          : route.screen;

  /* Publish the live header height so the sticky summary strip can sit
     directly beneath it (safe areas and logo size included). */
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const set = () => {
      const h = Math.round(el.getBoundingClientRect().height);
      document.documentElement.style.setProperty("--header-h", `${h}px`);
      /* anchored sections must clear the header + summary strip (8.4) */
      document.documentElement.style.scrollPaddingTop = `${h + 56}px`;
    };
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (updateReady) setUpdateMsg(true);
  }, [updateReady]);

  /* route-driven title, scroll-to-top, and focus on the screen's h2 */
  useEffect(() => {
    if (route.screen === "home") document.title = "Pave-Con Site Diary";
    else if (route.screen === "date") document.title = `Site diary — ${fmtFull(route.date)}`;
    else if (route.screen === "register") document.title = "Stock register — Pave-Con";
    else if (route.screen === "item") document.title = "Stock item — Pave-Con";
    else if (route.screen === "variance") document.title = "Variance report — Pave-Con";
    else if (route.screen === "recovery") document.title = "Handover & recovery — Pave-Con";
    else if (route.screen === "overview") document.title = "Overview — Pave-Con";
    else if (route.screen === "cloud") document.title = "Sync & team — Pave-Con";
    else if (route.screen === "admin") document.title = "Team & admin — Pave-Con";
    /* Invalid deep links render home; tidy the address so refresh/reload
       cannot land on a broken route again. */
    if (
      route.screen === "home" &&
      location.hash &&
      location.hash !== "#/" &&
      location.hash !== "#/home"
    ) {
      history.replaceState(history.state, "", "#/");
    }
    window.scrollTo(0, 0);
    focusHeading();
  }, [route, focusHeading]);

  /* theme from Dexie settings (auto | light | dark) */
  const theme = useLiveQuery(
    async () => await getSetting<"auto" | "light" | "dark">("theme"),
    [],
    "auto"
  );
  useEffect(() => {
    const apply = (mode: "auto" | "light" | "dark") => {
      const sysDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
      const dark = mode === "dark" || (mode === "auto" && sysDark);
      const el = document.documentElement;
      el.dataset.theme = dark ? "dark" : "light";
      el.classList.toggle("dark", dark);
      try {
        localStorage.setItem("pavecon-theme", mode);
      } catch {
        /* private mode */
      }
    };
    const mode = theme ?? "auto";
    apply(mode);
    if (mode === "auto") {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = () => apply("auto");
      mq.addEventListener?.("change", onChange);
      return () => mq.removeEventListener?.("change", onChange);
    }
  }, [theme]);

  return (
    <>
      <a
        href="#main"
        className="skip-link"
        data-testid="skip-link"
        onClick={(e) => {
          e.preventDefault();
          mainRef.current?.focus();
          mainRef.current?.scrollIntoView({ block: "start" });
        }}
      >
        Skip to main content
      </a>
      <header
        ref={headerRef}
        className="sticky top-0 z-40 px-3 pt-2 pb-2 flex items-center gap-3"
        style={{
          background: "var(--band)",
          color: "var(--on-band)",
          paddingTop: "calc(env(safe-area-inset-top, 0px) + 8px)",
        }}
        data-testid="app-header"
      >
        {/* logo plate: 6px white padding on the black band, artwork untouched */}
        <div className="rounded-2xl bg-white p-1.5 shrink-0">
          <LogoImage width={92} />
        </div>
        <div className="flex-1 min-w-0">
          <h1
            className="font-display text-base leading-[1.05]"
            style={{ color: "var(--on-band)" }}
          >
            {CONFIG.formTitle}
          </h1>
          <p className="text-xs leading-tight opacity-80 mt-0.5">{CONFIG.motto}</p>
        </div>
        <button
          type="button"
          className="btn-56"
          aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          data-testid="theme-toggle"
          onClick={() => void setSetting("theme", theme === "dark" ? "light" : "dark")}
          style={{
            background: "transparent",
            color: "var(--on-band)",
            borderColor: "#4a4a4a",
          }}
        >
          <Icon name={theme === "dark" ? "sun" : "moon"} size={20} />
        </button>
        <button
          type="button"
          className="btn-56"
          aria-label="Settings"
          data-testid="open-settings"
          onClick={() => setSettingsOpen(true)}
          style={{
            background: "transparent",
            color: "var(--on-band)",
            borderColor: "#4a4a4a",
          }}
        >
          <Icon name="gear" size={20} />
        </button>
      </header>

      {/* Update prompt in normal flow, never covering the header controls. */}
      {updateMsg && (
        <div
          data-testid="update-banner"
          className="px-3 py-2 flex items-center gap-3"
          style={{
            background: "var(--band)",
            color: "var(--on-band)",
            borderTop: "1px solid #3a3a3a",
          }}
        >
          <Icon name="cloudUploading" size={20} />
          <span className="text-sm flex-1 font-semibold">
            Update ready — reload when convenient
          </span>
          <button
            type="button"
            className="chip"
            style={{ color: "var(--on-band)", borderColor: "#4a4a4a", background: "transparent" }}
            onClick={() => {
              setUpdateMsg(false);
              clearUpdate();
            }}
          >
            Later
          </button>
          <button
            type="button"
            className="chip"
            data-testid="apply-update"
            style={{ color: "var(--on-accent)", background: "var(--accent)", borderColor: "transparent" }}
            onClick={() => {
              setUpdateMsg(false);
              clearUpdate();
              void flushNow().finally(() => {
                if (applyUpdateRequested) applyUpdateRequested();
                else location.reload();
              });
            }}
          >
            Reload
          </button>
        </div>
      )}

      {!connection.online && (
        <div
          data-testid="offline-banner"
          role="status"
          className="px-3 py-2 flex items-center gap-3"
          style={{ background: "var(--band)", color: "var(--on-band)", borderTop: "1px solid #3a3a3a" }}
        >
          <Icon name="warning" size={20} />
          <span className="text-sm flex-1 font-semibold">
            Offline — your report still saves on this phone
          </span>
        </div>
      )}

      {connection.online && connection.reconnected && (
        <div
          data-testid="reconnect-banner"
          role="status"
          className="px-3 py-2 flex items-center gap-3"
          style={{ background: "var(--band)", color: "var(--on-band)", borderTop: "1px solid #3a3a3a" }}
        >
          <Icon name="cloudUploading" size={20} />
          <span className="text-sm flex-1 font-semibold">
            Back online — reload if a PDF download failed
          </span>
          <button
            type="button"
            className="chip"
            data-testid="reconnect-dismiss"
            style={{ color: "var(--on-band)", borderColor: "#4a4a4a", background: "transparent" }}
            onClick={connection.dismiss}
          >
            Later
          </button>
          <button
            type="button"
            className="chip"
            data-testid="reconnect-reload"
            style={{ color: "var(--on-accent)", background: "var(--accent)", borderColor: "transparent" }}
            onClick={() => void flushNow().finally(() => location.reload())}
          >
            Reload
          </button>
        </div>
      )}

      <main id="main" ref={mainRef} tabIndex={-1}>
        <Suspense
          fallback={
            <p
              role="status"
              className="text-sm"
              style={{ padding: "24px 16px", color: "var(--muted)" }}
            >
              Loading…
            </p>
          }
        >
          {route.screen === "report" ? (
            <DiaryScreen key={route.id} reportId={route.id} />
          ) : route.screen === "date" ? (
            <DateLanding key={route.date} date={route.date} />
          ) : route.screen === "legacy" ? (
            <LegacyResolver date={route.date} />
          ) : route.screen === "register" ? (
            CONFIG.features.register ? <RegisterHome /> : <Home />
          ) : route.screen === "item" ? (
            CONFIG.features.register ? (
              <ItemDetail
                key={`${route.itemId}:${route.locationId}`}
                itemId={route.itemId}
                locationId={route.locationId}
              />
            ) : (
              <Home />
            )
          ) : route.screen === "variance" ? (
            CONFIG.features.register ? <VarianceReport /> : <Home />
          ) : route.screen === "recovery" ? (
            CONFIG.features.register ? <RecoveryScreen /> : <Home />
          ) : route.screen === "overview" ? (
            CONFIG.features.dashboard ? <Overview /> : <Home />
          ) : route.screen === "cloud" ? (
            CONFIG.features.register ? <CloudScreen /> : <Home />
          ) : route.screen === "admin" ? (
            CONFIG.features.register ? <AdminScreen /> : <Home />
          ) : (
            <Home />
          )}
          <ScreenReady key={routeKey} onReady={refocusHeading} />
        </Suspense>
      </main>

      <footer
        className="px-4 py-6 text-center text-xs md:text-sm"
        style={{ background: "var(--band)", color: "var(--on-band)" }}
      >
        <p className="font-display text-base mb-2" style={{ color: "var(--accent)" }}>
          {CONFIG.motto}
        </p>
        <p>
          {CONFIG.company} — {CONFIG.tagline}
        </p>
        <p className="opacity-80">{CONFIG.contact.address}</p>
        <p className="opacity-80">
          {CONFIG.contact.phone} · {CONFIG.contact.email}
        </p>
        <p className="opacity-60 mt-2 text-xs">{CONFIG.contactNote}</p>
        {/* Author credit: bottom-right of the footer, never competing with
            the client brand. Hidden from print by the print stylesheet. */}
        <div className="mt-4 flex justify-end">
          <OwnerCredit className="no-print" />
        </div>
      </footer>

      <SettingsSheet
        opened={settingsOpen}
        onClosed={() => setSettingsOpen(false)}
        theme={theme ?? "auto"}
      />

      <UndoSnackbar undo={undo} />
    </>
  );
}

/* Legacy #/report/YYYY-MM-DD links: one report → its id route, zero or many
   → the day landing. Old bookmarks and installed PWA shortcuts keep working. */
function LegacyResolver({ date }: { date: string }) {
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const list = await reportsForDate(date);
        if (!alive) return;
        if (list.length === 1) replaceWithReport(list[0]!.id);
        else replaceWithDateLanding(date);
      } catch {
        if (alive) replaceWithDateLanding(date);
      }
    })();
    return () => {
      alive = false;
    };
  }, [date]);
  return (
    <div className="max-w-3xl mx-auto p-6 text-sm" role="status" style={{ color: "var(--muted)" }}>
      Opening {fmtFull(date)}…
    </div>
  );
}

/* ---- settings sheet ---------------------------------------------------------- */

function SettingsSheet({
  opened,
  onClosed,
  theme,
}: {
  opened: boolean;
  onClosed: () => void;
  theme: "auto" | "light" | "dark";
}) {
  const [deferred, setDeferred] = useState((null as unknown as { prompt?: () => Promise<void> } | null));
  const [hasBackup, setHasBackup] = useState(false);
  useEffect(() => {
    if (!opened) return;
    let alive = true;
    void readPreV3Backup().then((b) => {
      if (alive) setHasBackup(!!b);
    });
    return () => {
      alive = false;
    };
  }, [opened]);
  const isIOS =
    /iphone|ipad|ipod/i.test(navigator.userAgent) &&
    !((navigator as { standalone?: boolean }).standalone === true) &&
    !window.matchMedia("(display-mode: standalone)").matches;
  const standalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as { standalone?: boolean }).standalone === true;

  useEffect(() => {
    const handler = (e: Event) => {
      e.preventDefault();
      setDeferred(e as unknown as { prompt?: () => Promise<void> });
    };
    window.addEventListener("beforeinstallprompt", handler);
    return () => window.removeEventListener("beforeinstallprompt", handler);
  }, []);

  const install = async () => {
    await deferred?.prompt?.();
    setDeferred(null);
  };

  const switchOff = async () => {
    await setSetting(CONFIG.activation.storeKey, null);
    location.reload();
  };

  return (
    <SheetWrap opened={opened} onClosed={onClosed} label="Settings">
      <span className="font-display text-2xl block mb-3">Settings</span>

      <div className="mb-4">
        <span className="font-display text-lg block mb-1">Theme</span>
        <div className="flex gap-2">
          {(["auto", "light", "dark"] as const).map((m) => (
            <button
              key={m}
              type="button"
              className={`chip flex-1 justify-center ${theme === m ? "on" : ""}`}
              aria-pressed={theme === m}
              data-testid={`theme-${m}`}
              onClick={() => void setSetting("theme", m)}
            >
              {m === "auto" ? "Auto" : m}
            </button>
          ))}
        </div>
      </div>

      {deferred && (
        <button
          type="button"
          data-testid="install-btn"
          className="chip w-full justify-center mb-2"
          onClick={() => void install()}
        >
          <Icon name="download" size={16} /> Install this app
        </button>
      )}
      {hasBackup && (
        <button
          type="button"
          data-testid="download-backup"
          className="chip w-full justify-center mb-2"
          onClick={() => void downloadPreV3Backup()}
        >
          <Icon name="download" size={16} /> Download pre-upgrade backup
        </button>
      )}
      {isIOS && !standalone && (
        <p className="text-sm mb-2" style={{ color: "var(--muted)" }}>
          iPhone: tap Share, then “Add to Home Screen”. Leave “Open as Web App” on.
        </p>
      )}

      <p className="text-sm mb-4" style={{ color: "var(--muted)" }}>
        Voice: use your keyboard's mic for offline dictation. Weather suggestions are
        off in this demo.
      </p>
      <button
        type="button"
        data-testid="switch-phone-off"
        className="chip w-full justify-center mb-1"
        onClick={() => void switchOff()}
      >
        <Icon name="lock" size={16} /> Lock this phone
      </button>
      <p className="text-xs" style={{ color: "var(--muted)" }}>
        Returns to the activation screen. Reports stay on this device.
      </p>
    </SheetWrap>
  );
}

/* ---- dev-only icons gallery (Gate G2) ------------------------------------------ */
/* Rendered when location.pathname === "/icons" (only wired in dev). */
export function IconGallery() {
  const grid = (theme: "light" | "dark") => (    <section
      data-theme={theme}
      className={theme === "dark" ? "dark" : ""}
      style={{
        background: theme === "dark" ? "#141414" : "#ffffff",
        color: theme === "dark" ? "#f5f5f5" : "#0b0b0b",
        padding: 12,
      }}
    >
      <h2 className="font-display text-xl mb-2">{theme} — 24 px / 48 px duotone</h2>
      <div className="grid grid-cols-5 gap-2" data-testid={`icon-sheet-${theme}`}>
        {ALL_ICONS.map((n) => (
          <div
            key={n}
            className="flex flex-col items-center p-1"
            style={{
              border: `1px solid ${theme === "dark" ? "#3a3a3a" : "#bdbdb8"}`,
              borderRadius: 10,
              background: theme === "dark" ? "#1c1c1c" : "#f6f6f2",
            }}
          >
            <Icon name={n} size={24} />
            <Icon name={n} size={48} duo />
            <span className="text-xs w-full text-center break-all" title={n}>
              {n}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
  return (
    <div className="p-2 flex flex-col gap-4">
      <h1 className="font-display text-3xl">Icon sheet — {ALL_ICONS.length} icons</h1>
      {grid("light")}
      {grid("dark")}
    </div>
  );
}
