// Controllers → Guest address: the address guests' sign-in pages are on
// (server/publicUrl.js). Turn on "Use my own address", type your domain
// or subdomain (added to this site on SiteGround), and Save: Foyer checks
// it reaches this Foyer, then sets every site up again so it uses it and
// checks each one (the list below). Check every site runs that again.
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

function Switch({ checked, onChange, disabled }) {
  return (
    <span className="relative inline-flex shrink-0">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="peer sr-only"
        aria-label="Use my own address"
      />
      <span className="h-6 w-11 rounded-full bg-line transition peer-checked:bg-brand peer-focus-visible:ring-4 peer-focus-visible:ring-brand/20" />
      <span className="pointer-events-none absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition peer-checked:translate-x-5" />
    </span>
  );
}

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
  return (
    <li className="flex gap-2 py-2 text-sm">
      {icon}
      <div className="min-w-0">
        <p className="font-medium">
          {s.name}{" "}
          <span className="font-normal text-muted">
            ·{" "}
            {s.kind === "omada"
              ? "Omada"
              : s.kind === "unifi"
                ? "UniFi"
                : "No controller"}
          </span>
        </p>
        <p className="break-words text-muted">{words}</p>
        {note && <p className="break-words text-xs text-muted">{note.text}</p>}
      </div>
    </li>
  );
}

export default function GuestAddress() {
  const [state, setState] = useState(null); // { url, where, current, guests }
  const [on, setOn] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(""); // "save", "apply"
  const [error, setError] = useState("");
  const [sites, setSites] = useState(null); // the last check of every site

  useEffect(() => {
    let live = true;
    api("/settings/guest-address")
      .then((got) => {
        if (!live) return;
        setState(got);
        setOn(Boolean(got.url));
        setTyped(got.url ? hostOf(got.url) : "");
      })
      .catch((err) => live && setError(err.message));
    return () => {
      live = false;
    };
  }, []);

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

  async function save(url) {
    setBusy("save");
    setError("");
    try {
      const got = await api("/settings/guest-address", {
        method: "PUT",
        body: { url },
      });
      setState(got);
      setOn(Boolean(got.url));
      setTyped(got.url ? hostOf(got.url) : "");
      setBusy("");
      // Every site moves to it (and is checked) straight away
      if (got.url) await applyAll();
      else setSites(null);
    } catch (err) {
      setError(err.message);
      setBusy("");
    }
  }

  function flip(next) {
    setOn(next);
    setError("");
    // Off: back to Foyer's own address
    if (!next && state?.where === "foyer") save(null);
  }

  const address = state?.url;
  const changed =
    on &&
    typed.trim() &&
    typed.trim().toLowerCase() !== hostOf(address ?? "").toLowerCase();
  const unifiSites = (sites ?? []).filter((s) => s.kind === "unifi" && s.setUp);
  const host = address ? new URL(address).hostname : "";
  const apacheCommand = `sudo sed -i --follow-symlinks 's#https://[A-Za-z0-9.-]*/guest/s/#https://${host}/guest/s/#g' /etc/apache2/sites-enabled/*.conf && sudo apache2ctl configtest && sudo systemctl reload apache2`;

  return (
    <div className="space-y-4 rounded-xl border border-line bg-white p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="flex gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-brand/10 text-brand">
            <Globe size={20} />
          </span>
          <div>
            <h2 className="font-semibold">Guest address</h2>
            <p className="text-sm text-muted">
              The address guests' sign-in pages are on. Use your own domain or
              subdomain: add it to this site on SiteGround first, with SSL on.
            </p>
          </div>
        </div>
        <Switch
          checked={on}
          onChange={flip}
          disabled={Boolean(busy) || !state}
        />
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
              (PUBLIC_URL on the host: saving one here takes its place)
            </span>
          )}
        </p>
      )}

      {on && (
        <form
          className="space-y-1"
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
              disabled={
                Boolean(busy) || !typed.trim() || (!changed && Boolean(address))
              }
              className={`${primaryButton} shrink-0`}
            >
              {busy === "save" ? (
                <WifiLoader size={18} />
              ) : (
                <CircleCheck size={18} />
              )}
              {busy === "save" ? "Checking…" : "Save"}
            </button>
          </div>
          <p className={hintClass}>
            Foyer checks the address reaches this Foyer before using it, then
            moves every site to it.
          </p>
        </form>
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
