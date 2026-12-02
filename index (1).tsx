import { createFileRoute } from "@tanstack/react-router";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Languages, RefreshCw, X } from "lucide-react";
import { isWeekendMarketClosed } from "@/lib/market-hours";
import { sendTelegram } from "@/lib/gold.functions";
import { hasCrossedStop, levelsValid, liveEntryZone, lotSize, type Signal, type Timeframe } from "@/lib/analysis";
import { livePriceQuery, marketQuery } from "@/lib/market-queries";
import { dict, type Key, type Lang } from "@/lib/i18n";
import { chime, useStored } from "@/lib/use-stored";
import { fmtLocal, normalizeTrade, type Trade } from "@/lib/trades";
import { AlertsSettings, DEFAULT_SETTINGS, type Settings } from "@/components/alerts-settings";
import { LotCalculator } from "@/components/lot-calculator";
import { PriceBar, SignalCard } from "@/components/signal-card";
import { TradesPanel } from "@/components/trades-panel";

const TFS: Timeframe[] = ["M15", "H1", "H4"];

export const Route = createFileRoute("/")({
  validateSearch: (s: Record<string, unknown>): { tf?: Timeframe } => {
    const tf = s["tf"];
    return tf === "H1" || tf === "H4" || tf === "M15" ? { tf } : {};
  },
  loaderDeps: ({ search }) => ({ tf: search.tf ?? "M15" }),
  loader: ({ context, deps }) => Promise.all([
    context.queryClient.ensureQueryData(marketQuery(deps.tf)),
    context.queryClient.ensureQueryData(livePriceQuery),
  ]),
  head: () => ({
    meta: [
      { title: "Gold Signal Pro — XAUUSD signals for manual trading" },
      { name: "description", content: "Live XAUUSD buy/sell signals with entry, TP, SL, XM gold lot size calculator and personal trade log." },
      { property: "og:title", content: "Gold Signal Pro — XAUUSD signals" },
      { property: "og:description", content: "Live gold signals, XM lot calculator and bilingual trade tracker." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Index,
});

function useNow(ms = 1000) {
  const [n, setN] = useState(0);
  useEffect(() => {
    setN(Date.now());
    const i = setInterval(() => setN(Date.now()), ms);
    return () => clearInterval(i);
  }, [ms]);
  return n;
}

function tgText(s: Signal, lang: Lang, currentPrice = s.price) {
  const zone = liveEntryZone(currentPrice, s.atr);
  return `🟡 <b>XAUUSD ${s.type}</b> (${s.tf})\nEntry: ${zone.entryLow} – ${zone.entryHigh}\nSL: ${s.sl}\nTP1: ${s.tp1}\nTP2: ${s.tp2}\nTP3: ${s.tp3}\nConfidence: ${s.confidence}%\nValid until: ${fmtLocal(s.validUntil, lang)}\nClose by: ${fmtLocal(s.closeBy, lang)}`;
}

function Index() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const tf = search.tf ?? "M15";
  const [lang, setLang] = useStored<Lang>("gsd.lang", "en");
  const t = (k: Key) => dict[lang][k];
  const { data } = useSuspenseQuery(marketQuery(tf));
  const { data: quote } = useSuspenseQuery(livePriceQuery);
  const [settings, setSettings, settingsReady] = useStored<Settings>("gsd.settings", DEFAULT_SETTINGS);
  const [trades, setTrades, tradesReady] = useStored<Trade[]>("gsd.trades", []);
  const [seen, setSeen, seenReady] = useStored<string[]>("gsd.seen", []);
  const [invalidatedIds, setInvalidatedIds] = useStored<string[]>("gsd.invalidated", []);
  const [banner, setBanner] = useState("");
  const [symbol, setSymbol] = useStored<"XAUUSD" | "GOLD">("gsd.symbol", "XAUUSD");
  const qc = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    try { await Promise.all([qc.refetchQueries({ queryKey: ["market", tf] }), qc.refetchQueries({ queryKey: ["live-price"] })]); } finally { setRefreshing(false); }
  };
  const sendTg = useServerFn(sendTelegram);
  const now = useNow();
  const sig = data.signal;
  const currentPrice = now ? quote.price ?? sig?.price : sig?.price;
  const stopCrossed = !!sig && currentPrice !== undefined && (hasCrossedStop(sig, currentPrice) || !levelsValid(sig, currentPrice));
  const setupInvalidated = !!sig && (invalidatedIds.includes(sig.id) || stopCrossed);
  const tokenOk = /^\d+:[\w-]{20,}$/.test(settings.botToken);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";
  }, [lang]);
  useEffect(() => {
    if (settingsReady) setSettings((s) => ({ ...DEFAULT_SETTINGS, ...s }));
  }, [settingsReady, setSettings]);
  useEffect(() => {
    if (tradesReady) setTrades((all) => all.map(normalizeTrade));
  }, [tradesReady, setTrades]);

  const sigId = sig?.id;
  useEffect(() => {
    if (!sigId || !stopCrossed) return;
    setInvalidatedIds((ids) => ids.includes(sigId) ? ids : [...ids.slice(-20), sigId]);
  }, [sigId, stopCrossed]);

  useEffect(() => {
    if (!seenReady || !sig || sig.type === "WAIT" || seen.includes(sig.id)) return;
    setSeen((s) => [...s.slice(-50), sig.id]);
    if (setupInvalidated || Date.now() > sig.validUntil) return;
    const text = `${t("newSignal")}: ${sig.type === "BUY" ? t("buy") : t("sell")} ${sig.tf} @ ${currentPrice ?? sig.price}`;
    if (settings.sound) chime("signal");
    if (settings.visual) { setBanner(text); toast.success(text); }
    if (settings.tg && settings.chatId && tokenOk) void sendTg({ data: { chatId: settings.chatId, botToken: settings.botToken, text: tgText(sig, lang, currentPrice) } });
    // Alert only when a newly generated signal first appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig?.id, seenReady, setupInvalidated]);

  const tick = Math.floor(now / 5000);
  useEffect(() => {
    if (!now) return;
    const expired = trades.filter((x) => x.exit === undefined && !x.notified && now > x.closeBy);
    const soon = trades.filter((x) => x.exit === undefined && !x.warned && !x.notified && now <= x.closeBy && x.closeBy - now <= 15 * 60e3);
    if (!expired.length && !soon.length) return;
    const messages = [
      ...expired.map((x) => `${t("windowEnd")}: ${x.side} ${x.tf} @ ${x.entry}`),
      ...soon.map((x) => `${t("exitSoon")}: ${x.side} ${x.tf} @ ${x.entry}`),
    ];
    if (settings.sound) chime("exit");
    if (settings.visual) {
      setBanner(messages[0] ?? "");
      messages.forEach((m) => toast.warning(m));
    }
    if (settings.tg && settings.tgExit && settings.chatId && tokenOk) {
      messages.forEach((text) => { void sendTg({ data: { chatId: settings.chatId, botToken: settings.botToken, text: `⚠️ ${text}` } }); });
    }
    setTrades((all) => all.map((x) => ({
      ...x,
      ...(expired.some((d) => d.id === x.id) ? { notified: true, warned: true } : {}),
      ...(soon.some((d) => d.id === x.id) ? { warned: true } : {}),
    })));
    // Check the lightweight five-second tick; notified/warned flags prevent repeats.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);

  return (
    <div className="mx-auto min-h-screen max-w-xl px-4 pb-16 pt-4">
      <header className="space-y-3">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
          <div className="min-w-0">
            <h1 className="truncate text-xl font-bold text-primary">{t("app")}</h1>
            <p className="text-xs text-muted-foreground">{t("sub")}</p>
          </div>
          <button type="button" onClick={() => setLang(lang === "en" ? "ar" : "en")} className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border px-3 py-2 text-sm" aria-label="Language">
            <Languages className="size-4" /> {lang === "en" ? "العربية" : "English"}
          </button>
        </div>
        <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2">
          <div role="group" aria-label={t("symbol")} className="flex rounded-lg bg-muted p-1">
            {(["XAUUSD", "GOLD"] as const).map((s) => (
              <button type="button" key={s} aria-pressed={symbol === s} onClick={() => setSymbol(s)} className={`rounded-md px-2 py-1 text-xs font-semibold ${symbol === s ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}>{s}</button>
            ))}
          </div>
          <span className={`justify-self-start rounded-md border px-2 py-1 text-xs font-semibold ${now && isWeekendMarketClosed(now) ? "border-border bg-secondary text-foreground" : "border-bull/50 text-bull"}`}>
            {now && isWeekendMarketClosed(now) ? t("weekendClosed") : t("marketOpen")}
          </span>
          <button type="button" onClick={() => void refresh()} disabled={refreshing} className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-60">
            <RefreshCw className={`size-4 ${refreshing ? "animate-spin" : ""}`} /> {t("refresh")}
          </button>
        </div>
        <p className="text-[11px] text-muted-foreground">{t("lastUpdated")}: {now ? fmtLocal(Math.max(data.fetchedAt, quote.fetchedAt), lang, true, true) : "—"}</p>
      </header>

      {banner && settings.visual && (
        <div role="alert" className="mt-3 flex items-start justify-between gap-3 rounded-xl border border-primary/50 bg-accent p-3 text-sm">
          <span>{banner}</span>
          <button type="button" aria-label={t("dismiss")} onClick={() => setBanner("")} className="shrink-0 rounded-md bg-secondary p-1"><X className="size-4" /></button>
        </div>
      )}

      <PriceBar data={data} quote={quote} lang={lang} now={now} />
      <div role="tablist" aria-label={t("timeframe")} className="mt-4 grid grid-cols-3 gap-1 rounded-xl bg-muted p-1">
        {TFS.map((x) => (
          <button type="button" key={x} role="tab" aria-selected={x === tf} onClick={() => void navigate({ search: { tf: x } })}
            className={`rounded-lg py-2 text-sm font-semibold ${x === tf ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}>{x}</button>
        ))}
      </div>

      {data.error || !sig ? <p className="mt-4 rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">{t("error")}</p> : (
        <SignalCard sig={sig} currentPrice={currentPrice ?? sig.price} invalidated={setupInvalidated} lang={lang} now={now} onEnter={() => {
          if (sig.type === "WAIT" || setupInvalidated) return;
          const side = sig.type === "SELL" ? "SELL" : "BUY";
          const entryPrice = currentPrice ?? sig.price;
          const lot = lotSize(settings.balance, settings.risk, entryPrice, sig.sl);
          const openedAt = Date.now();
          setTrades((all) => [{
            id: `${sig.id}-${openedAt}`, side, tf: sig.tf, entry: entryPrice, sl: sig.sl, tp1: sig.tp1, tp2: sig.tp2, tp3: sig.tp3,
            lot, openedAt, closeBy: sig.closeBy,
          }, ...all]);
          toast.success(t("loggedOk"));
        }} />
      )}

      {sig && !setupInvalidated && <LotCalculator key={sig.id} sig={{ ...sig, price: currentPrice ?? sig.price }} lang={lang} balance={settings.balance} risk={settings.risk} set={(balance, risk) => setSettings((s) => ({ ...s, balance, risk }))} />}
      <TradesPanel trades={trades} setTrades={setTrades} lang={lang} lastPrice={currentPrice} now={now} />
      <AlertsSettings settings={settings} set={setSettings} lang={lang} onTest={async () => {
        if (!settings.chatId || !tokenOk) return { ok: false, error: t("badToken") };
        return sendTg({ data: { chatId: settings.chatId, botToken: settings.botToken, text: `🔔 Gold Signal Pro\n${t("testMessage")}` } });
      }} />
      <footer className="mt-6 rounded-xl border border-primary/30 bg-accent/40 p-3 text-xs leading-relaxed text-muted-foreground">⚠️ {t("disclaimer")}</footer>
    </div>
  );
}
