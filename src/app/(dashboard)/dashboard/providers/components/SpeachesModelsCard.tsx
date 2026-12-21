"use client";

/**
 * Speaches model manager (provider page → Speaches): the models installed on the
 * self-hosted server, and every Piper / Kokoro voice and Whisper model it can download.
 * Installed models become `speaches/<model id>` for /v1/audio/speech and
 * /v1/audio/transcriptions. Backed by /api/speaches/models.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import Icon from "@/shared/components/Icon";
import { Badge, Button, Card, IconChip, Input } from "@/shared/components";
import { matchesSearch } from "@/shared/utils/turkishText";

interface SpeachesModel {
  id: string;
  task: "text-to-speech" | "automatic-speech-recognition";
  languages: string[];
  voices: string[];
}

type Family = "piper" | "kokoro" | "whisper" | "other";
const FAMILIES: Family[] = ["piper", "kokoro", "whisper", "other"];

function familyOf(model: SpeachesModel): Family {
  const id = model.id.toLowerCase();
  if (model.task === "automatic-speech-recognition") return "whisper";
  if (id.includes("piper")) return "piper";
  if (id.includes("kokoro")) return "kokoro";
  return "other";
}

interface ModelsResponse {
  baseUrl: string;
  installed: SpeachesModel[];
  available: SpeachesModel[] | null;
}

async function fetchModels(withAvailable: boolean): Promise<ModelsResponse> {
  const res = await fetch(`/api/speaches/models${withAvailable ? "?available=1" : ""}`);
  if (!res.ok) throw new Error(await readError(res));
  return (await res.json()) as ModelsResponse;
}

async function readError(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  return body?.error?.message || `HTTP ${res.status}`;
}

export default function SpeachesModelsCard() {
  const t = useTranslations("speaches");
  const [baseUrl, setBaseUrl] = useState<string | null>(null);
  const [installed, setInstalled] = useState<SpeachesModel[]>([]);
  const [available, setAvailable] = useState<SpeachesModel[] | null>(null);
  const [family, setFamily] = useState<Family>("piper");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [browsing, setBrowsing] = useState(false);
  const [busy, setBusy] = useState<Record<string, "download" | "delete">>({});
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // State is only set once the request settles (never synchronously in the effect).
  const load = useCallback(
    (withAvailable: boolean) =>
      fetchModels(withAvailable)
        .then((data) => {
          setBaseUrl(data.baseUrl);
          setInstalled(data.installed);
          if (data.available) setAvailable(data.available);
          setMsg(null);
        })
        .catch((err: unknown) => {
          setMsg({ ok: false, text: err instanceof Error ? err.message : t("loadFailed") });
        })
        .finally(() => {
          setLoading(false);
          setBrowsing(false);
        }),
    [t]
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const browse = useCallback(() => {
    setBrowsing(true);
    void load(true);
  }, [load]);

  const act = useCallback(
    async (modelId: string, kind: "download" | "delete") => {
      setBusy((b) => ({ ...b, [modelId]: kind }));
      setMsg(null);
      try {
        const res = await fetch("/api/speaches/models", {
          method: kind === "download" ? "POST" : "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ modelId }),
        });
        if (!res.ok) throw new Error(await readError(res));
        const data = (await res.json()) as { installed: SpeachesModel[] };
        setInstalled(data.installed);
        setMsg({
          ok: true,
          text:
            kind === "download"
              ? t("downloaded", { model: modelId })
              : t("deleted", { model: modelId }),
        });
      } catch (err) {
        setMsg({ ok: false, text: err instanceof Error ? err.message : t("actionFailed") });
      } finally {
        setBusy((b) => {
          const next = { ...b };
          delete next[modelId];
          return next;
        });
      }
    },
    [t]
  );

  const installedIds = useMemo(() => new Set(installed.map((m) => m.id)), [installed]);

  const counts = useMemo(() => {
    const result: Record<Family, number> = { piper: 0, kokoro: 0, whisper: 0, other: 0 };
    for (const model of available ?? []) result[familyOf(model)] += 1;
    return result;
  }, [available]);

  const shown = useMemo(() => {
    return (available ?? [])
      .filter((model) => familyOf(model) === family)
      .filter(
        (model) =>
          matchesSearch(model.id, query) ||
          model.languages.some((lang) => matchesSearch(lang, query))
      )
      .sort((a, b) => a.id.localeCompare(b.id));
  }, [available, family, query]);

  return (
    <Card padding="md">
      <div className="flex items-center gap-3 mb-4">
        <IconChip size="sm" tone="info">
          <Icon name="record_voice_over" />
        </IconChip>
        <div className="flex-1 min-w-0">
          <h3 className="ci-heading" data-size="sm">
            {t("title")}
          </h3>
          <p className="text-xs text-text-muted">
            {baseUrl ? t("server", { url: baseUrl }) : t("description")}
          </p>
        </div>
        <Button size="sm" variant="secondary" loading={browsing} onClick={browse}>
          {available ? t("refresh") : t("browse")}
        </Button>
      </div>

      {msg && (
        <div
          className={`flex items-center gap-1.5 mb-3 px-2 py-1.5 rounded text-xs ${
            msg.ok ? "bg-success/10 text-success" : "bg-error/10 text-error"
          }`}
        >
          <Icon name={msg.ok ? "check_circle" : "error"} size={12} />
          {msg.text}
        </div>
      )}

      <section className="mb-4">
        <h4 className="text-xs font-medium mb-2">{t("installed", { count: installed.length })}</h4>
        {loading ? (
          <p className="text-xs text-text-muted">{t("loading")}</p>
        ) : installed.length === 0 ? (
          <p className="text-xs text-text-muted">{t("noneInstalled")}</p>
        ) : (
          <ul className="space-y-1">
            {installed.map((model) => (
              <li key={model.id} className="flex items-center gap-2 text-xs">
                <Badge variant={model.task === "text-to-speech" ? "info" : "success"}>
                  {model.task === "text-to-speech" ? t("tts") : t("stt")}
                </Badge>
                <code className="flex-1 truncate">speaches/{model.id}</code>
                <Button
                  size="2xs"
                  variant="destructive-ghost"
                  loading={busy[model.id] === "delete"}
                  disabled={Boolean(busy[model.id])}
                  onClick={() => void act(model.id, "delete")}
                >
                  {t("delete")}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {available && (
        <section>
          <div className="flex flex-wrap items-center gap-2 mb-2">
            {FAMILIES.filter((f) => f !== "other" || counts.other > 0).map((f) => (
              <Button
                key={f}
                size="2xs"
                variant={family === f ? "primary" : "ghost"}
                onClick={() => setFamily(f)}
              >
                {t(`family.${f}`, { count: counts[f] })}
              </Button>
            ))}
            <div className="flex-1 min-w-40">
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("search")}
              />
            </div>
          </div>
          <p className="text-xs text-text-muted mb-2">{t("downloadHint")}</p>
          <ul className="space-y-1 max-h-96 overflow-y-auto pr-1">
            {shown.map((model) => {
              const isInstalled = installedIds.has(model.id);
              return (
                <li key={model.id} className="flex items-center gap-2 text-xs">
                  <code className="flex-1 truncate" title={model.id}>
                    {model.id}
                  </code>
                  {model.languages.length > 0 && (
                    <span className="text-text-muted shrink-0">{model.languages.join(", ")}</span>
                  )}
                  {isInstalled ? (
                    <Badge variant="success">{t("isInstalled")}</Badge>
                  ) : (
                    <Button
                      size="2xs"
                      variant="secondary"
                      loading={busy[model.id] === "download"}
                      disabled={Boolean(busy[model.id])}
                      onClick={() => void act(model.id, "download")}
                    >
                      {t("download")}
                    </Button>
                  )}
                </li>
              );
            })}
            {shown.length === 0 && <li className="text-xs text-text-muted">{t("noMatches")}</li>}
          </ul>
        </section>
      )}
    </Card>
  );
}
