// Controllers → Guest address: the address guests' sign-in pages are on
// (server/publicUrl.js). Foyer lists the addresses it has been reached on
// (your domains and subdomains added to this site on SiteGround, and
// SiteGround's own), each checked over https: "Use this" on a ready one,
// or type another under "Another address". Foyer then sets every site up
// again so it uses it and checks each one (the list below). Check every
// site runs that again.
import { useEffect, useState } from "react";
import {
  CircleAlert,
  CircleCheck,
  Globe,
  MinusCircle,
  RefreshCw,
} from "lucide-react";
import { api } from "../api";
import WifiLoader from "./WifiLoader";
import CopyBox from "./CopyBox";
import {
  hintClass,
  inputClass,
  labelClass,
  primaryButton,
  secondaryButton,
} from "./formStyles";

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

// One site in the list: does it use the guest address?
function SiteLine({ s, address }) {
  let icon;
  let words;
  if (!s.setUp) {
    icon = <MinusCircle size={16} className="mt-0.5 shrink-0 text-muted" />;
    words = "Not set up on a controller yet: it uses the address when it is";
  } else if (s.error) {
    icon = <CircleAlert size={16} className="mt-0.5 shrink-0 text-red-600" />;
    words = s.error;
  } else if (s.check?.usesAddress) {
    icon = (
      <CircleCheck size={16} className="mt-0.5 shrink-0 text-emerald-600" />
    );
    words = `Guests get the sign-in page on ${hostOf(address)}`;
  } else {
    const why =
      s.check?.steps?.find((st) => st.ok === false)?.text ??
      s.check?.summary ??
      "Not checked";
    icon = <CircleAlert size={16} className="mt-0.5 shrink-0 text-red-600" />;
    words = s.check?.controllerDown
      ? why
      : `Not on ${hostOf(address)} yet: ${why}`;
  }
  const note = s.check?.steps?.find(
    (st) => st.ok === null && /Apache/.test(st.text),
  );
  const kind =
    s.kind === "omada"
      ? "Omada"
      : s.kind === "unifi"
        ? "UniFi"
        : "No controller";
  return (
    <li className="flex gap-2 py-2 text-sm">
      {icon}
      <div className="min-w-0">
        <p className="font-medium">
          {s.name} <span className="font-normal text-muted">· {kind}</span>
        </p>
        <p className="break-words text-muted">{words}</p>
        {note && <p className="break-words text-xs text-muted">{note.text}</p>}
      </div>
    </li>
  );
}

// One address Foyer is reached on: ready or not, and Use this
function AddressLine({ a, inUse, busy, picking, onUse }) {
  return (
    <li className="flex flex-wrap items-center gap-3 px-3 py-2.5">
      {a.problem ? (
        <CircleAlert size={16} className="shrink-0 text-amber-600" />
      ) : (
        <CircleCheck size={16} className="shrink-0 text-emerald-600" />
      )}
      <div className="min-w-0 flex-1">
        <p className="font-medium break-all">{a.host}</p>
        <p className="text-xs break-words text-muted">
          {a.problem ?? "Ready: https works and it reaches this Foyer"}
        </p>
      </div>
      {inUse ? (
        <span className="rounded-full bg-brand/10 px-2.5 py-1 text-xs font-medium text-brand">
          In use
        </span>
      ) : (
        <button
          type="button"
          onClick={onUse}
          disabled={busy || Boolean(a.problem)}
          className={secondaryButton}
        >
          {picking ? <WifiLoader size={16} /> : <Globe size={16} />}
          {picking ? "Switching…" : "Use this"}
        </button>
      )}
    </li>
  );
}

export default function GuestAddress() {
  const [state, setState] = useState(null); // { url, where, current, guests, addresses }
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(""); // "save", "apply"
  const [picking, setPicking] = useState(null); // the address being switched to
  const [error, setError] = useState("");
  const [sites, setSites] = useState(null); // the last check of every site

  useEffect(() => {
    let live = true;
    api("/settings/guest-address")
      .then((got) => live && setState(got))
      .catch((err) => live && setError(err.message));
    return () => {
      live = false;
    };
  }, []);

  // Only allow the guest address: other addresses send everyone there
  async function setOnly(on) {
    setBusy("only");
    setError("");
    try {
      const got = await api("/settings/guest-address/only", {
        method: "PUT",
        body: { on },
      });
      setState((was) => ({ ...was, ...got }));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function applyAll() {
    setBusy("apply");
    setError("");
    try {
      const got = await api("/settings/guest-address/apply", {
        method: "POST",
      });
      setSites(got.sites);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  // url null: stop using one (guests go to the address used to manage Foyer)
  async function save(url) {
    setBusy("save");
    setPicking(url ?? "");
    setError("");
    try {
      const got = await api("/settings/guest-address", {
        method: "PUT",
        body: { url },
      });
      setState((was) => ({ ...was, ...got }));
      setTyped("");
      setBusy("");
      setPicking(null);
      // Every site moves to it (and is checked) straight away
      if (got.url) await applyAll();
      else setSites(null);
    } catch (err) {
      setError(err.message);
      setBusy("");
      setPicking(null);
    }
  }

  const address = state?.url;
  // Managing Foyer on the guest address now (needed to turn Only allow on)
  const onIt =
    Boolean(address) &&
    typeof window !== "undefined" &&
    window.location.host === hostOf(address);
  const otherHost =
    state?.addresses
      ?.map((a) => a.host)
      .find((h) => address && h !== hostOf(address)) ?? "kyvr3.sg-host.com";
  const unifiSites = (sites ?? []).filter((s) => s.kind === "unifi" && s.setUp);
  const host = address ? new URL(address).hostname : "";
  const apacheCommand = `sudo sed -i --follow-symlinks 's#https://[A-Za-z0-9.-]*/guest/s/#https://${host}/guest/s/#g' /etc/apache2/sites-enabled/*.conf && sudo apache2ctl configtest && sudo systemctl reload apache2`;

  return (
    <div className="space-y-4 rounded-xl border border-line bg-white p-5">
      <div className="flex gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-brand/10 text-brand">
          <Globe size={20} />
        </span>
        <div>
          <h2 className="font-semibold">Guest address</h2>
          <p className="text-sm text-muted">
            The address guests' sign-in pages are on. Add your domain or
            subdomain to this site on SiteGround (with SSL on) and open Foyer on
            it once: it shows up here, and you can switch to it.
          </p>
        </div>
      </div>

      {state && (
        <p className="text-sm">
          <span className="text-muted">Guests go to </span>
          <span className="font-medium break-all">{hostOf(state.guests)}</span>
          {!address && (
            <span className="text-muted"> (the address you're using now)</span>
          )}
          {state.where === "env" && (
            <span className="text-muted">
              {" "}
              (PUBLIC_URL on the host: choosing one here takes its place)
            </span>
          )}
        </p>
      )}

      {!state && !error && (
        <p className="flex items-center gap-2 text-sm text-muted">
          <WifiLoader size={16} /> Checking the addresses Foyer is reached on…
        </p>
      )}

      {state?.addresses?.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-sm font-semibold">Addresses Foyer is reached on</p>
          <ul className="divide-y divide-line rounded-lg border border-line">
            {state.addresses.map((a) => (
              <AddressLine
                key={a.host}
                a={a}
                inUse={address === a.origin}
                busy={Boolean(busy)}
                picking={picking === a.origin}
                onUse={() => save(a.origin)}
              />
            ))}
          </ul>
        </div>
      )}

      {state && (
        <details className="text-sm">
          <summary className="cursor-pointer font-medium text-muted hover:text-ink">
            Another address
          </summary>
          <form
            className="mt-2 space-y-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (typed.trim()) save(typed.trim());
            }}
          >
            <label className={labelClass} htmlFor="guest-address">
              Your domain or subdomain
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id="guest-address"
                className={inputClass}
                value={typed}
                onChange={(e) => setTyped(e.target.value.replace(/\s/g, ""))}
                placeholder="wifi.yourdomain.com"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                inputMode="url"
              />
              <button
                type="submit"
                disabled={Boolean(busy) || !typed.trim()}
                className={`${primaryButton} shrink-0`}
              >
                {busy === "save" && picking === typed.trim() ? (
                  <WifiLoader size={18} />
                ) : (
                  <CircleCheck size={18} />
                )}
                {busy === "save" && picking === typed.trim()
                  ? "Checking…"
                  : "Use this"}
              </button>
            </div>
            <p className={hintClass}>
              Foyer checks it reaches this Foyer before using it.
            </p>
          </form>
          {address && state.where === "foyer" && (
            <button
              type="button"
              onClick={() => save(null)}
              disabled={Boolean(busy)}
              className="mt-3 text-left text-xs text-muted underline hover:text-ink"
            >
              Stop using {hostOf(address)}: send guests to the address I'm
              managing Foyer on
            </button>
          )}
        </details>
      )}

      {address && state?.where === "foyer" && (
        <label className="flex cursor-pointer items-center justify-between gap-4 rounded-lg border border-line px-3 py-2.5">
          <span className="min-w-0">
            <span className="block text-sm font-medium">
              Only allow {hostOf(address)}
            </span>
            <span className="block text-xs text-muted">
              {state.only
                ? `Foyer's other addresses (like ${otherHost}) send everyone to ${hostOf(address)}.`
                : `Turn on to stop Foyer being used on its other addresses (like ${otherHost}): they send everyone to ${hostOf(address)} instead.`}
              {!onIt &&
                !state.only &&
                ` Open Foyer on ${hostOf(address)} to turn this on.`}
            </span>
          </span>
          <span className="relative inline-flex shrink-0">
            <input
              type="checkbox"
              checked={Boolean(state.only)}
              disabled={Boolean(busy) || (!onIt && !state.only)}
              onChange={(e) => setOnly(e.target.checked)}
              className="peer sr-only"
            />
            <span className="h-6 w-11 rounded-full bg-line transition peer-checked:bg-brand peer-disabled:opacity-50 peer-focus-visible:ring-4 peer-focus-visible:ring-brand/20" />
            <span className="pointer-events-none absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition peer-checked:translate-x-5" />
          </span>
        </label>
      )}

      {address && (
        <div className="space-y-2 border-t border-line pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold">Sites on {hostOf(address)}</p>
            <button
              type="button"
              onClick={applyAll}
              disabled={Boolean(busy)}
              className={secondaryButton}
            >
              {busy === "apply" ? (
                <WifiLoader size={16} />
              ) : (
                <RefreshCw size={16} />
              )}
              {busy === "apply"
                ? "Checking every site…"
                : sites
                  ? "Check every site again"
                  : "Check every site"}
            </button>
          </div>
          {busy === "apply" && !sites && (
            <p className="text-sm text-muted">
              Setting each site up on its controller and checking it. This takes
              a few seconds a site.
            </p>
          )}
          {sites && (
            <ul className="divide-y divide-line">
              {sites.map((s) => (
                <SiteLine key={s.id} s={s} address={address} />
              ))}
            </ul>
          )}
          {unifiSites.length > 0 && (
            <details className="rounded-lg bg-page p-3 text-sm">
              <summary className="cursor-pointer font-medium">
                UniFi: send guests straight to {host}
              </summary>
              <p className="mt-2 text-muted">
                UniFi guests come through the controller server, whose Apache
                sends them to Foyer at a fixed address. Run this on the
                controller server so it sends them to {host}:
              </p>
              <div className="mt-2">
                <CopyBox text={apacheCommand} />
              </div>
              <p className="mt-2 text-xs text-muted">
                It changes the Foyer address in the Apache settings, checks
                them, and reloads Apache. Then press Check every site again.
              </p>
            </details>
          )}
        </div>
      )}

      {error && (
        <p className="flex gap-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
          <CircleAlert size={16} className="mt-0.5 shrink-0" />
          {error}
        </p>
      )}
    </div>
  );
}
