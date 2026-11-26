import { Trans, useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import type { ModelCatalogEntry, ModelCredential } from "@rakazo/contracts";
import { canonicalPiProviderId } from "@rakazo/contracts";
import { modelCatalogSearchText } from "@rakazo/core";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
  CommandSeparator,
  ListSearchInput,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";

/** Which of a connection's provider's models the pickers list. Display only; empty shows all. */
export function ShownModelsField({
  credential,
  catalog,
  onSaved,
}: {
  credential: ModelCredential;
  catalog: readonly ModelCatalogEntry[];
  onSaved: () => void;
}) {
  const rpc = useSpaceRpc();
  const { t } = useLingui();
  const provider = canonicalPiProviderId(credential.provider);
  // Decision models run only as the approval checker, so they come from that role's list.
  const { data: approvalCatalog } = useQuery({
    queryKey: ["shown-models-approval", provider],
    queryFn: () => rpc.models.forRole({ role: "approval" }),
    staleTime: 60_000,
  });
  const models = useMemo(
    () => [
      ...catalog.filter(
        (entry) =>
          canonicalPiProviderId(entry.provider) === provider &&
          entry.protocol !== "decisions" &&
          !entry.placeholder &&
          !entry.managed,
      ),
      ...(approvalCatalog ?? [])
        .filter(
          (entry) =>
            entry.protocol === "decisions" && canonicalPiProviderId(entry.provider) === provider,
        )
        .map((entry) => ({ ...entry, label: `${entry.label} · ${t`Approval`}` })),
    ],
    [catalog, provider, approvalCatalog, t],
  );
  const saved = credential.shownModelIds;
  const [shown, setShown] = useState<string[]>(saved ?? []);
  useEffect(() => setShown(saved ?? []), [saved]);
  const [open, setOpen] = useState(false);
  // "Hide all" starts an empty pick; nothing is saved until the first model is checked.
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // Asks the provider for its current models now, so a just-released one appears.
  const refreshModels = () => {
    setRefreshing(true);
    setError(null);
    rpc.models
      .refreshCatalog({ provider: credential.provider })
      .then(onSaved, (err: unknown) => setError(errorText(err, t`Could not refresh models`)))
      .finally(() => setRefreshing(false));
  };
  const { query, setQuery, showSearch, visible } = useListSearch(models, {
    text: modelCatalogSearchText,
  });
  if (models.length < 2) return null;

  const all = shown.length === 0;
  const checked = (id: string) => !picking && (all || shown.includes(id));
  const save = (next: string[]) => {
    const before = shown;
    setShown(next);
    setError(null);
    rpc.models
      .setShownModels({ credentialId: credential.id, modelIds: next })
      .then(onSaved, (err: unknown) => {
        setShown(before);
        setError(errorText(err, t`Could not save models`));
      });
  };
  const toggle = (id: string) => {
    if (picking) {
      setPicking(false);
      return save([id]);
    }
    const current = all ? models.map((entry) => entry.id) : shown;
    if (!checked(id)) return save([...current, id]);
    // The last model stays: an empty list would show every model again.
    if (current.length === 1) return;
    const next = current.filter((entry) => entry !== id);
    save(next.length === models.length ? [] : next);
  };
  const count = shown.filter((id) => models.some((entry) => entry.id === id)).length;
  const total = models.length;
  const summary = all || count === 0 ? t`All models` : t`${count} of ${total} shown`;

  return (
    <div className="mb-6">
      <div className="flex items-center justify-between gap-2">
        <span className="block text-body text-muted-foreground">
          <Trans>Models</Trans>
        </span>
        <button
          type="button"
          aria-label={t`Refresh models`}
          title={t`Refresh models`}
          disabled={refreshing}
          onClick={refreshModels}
          className="rounded-md p-1 text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60"
        >
          <RefreshCw
            aria-hidden
            className={`size-4 ${refreshing ? "animate-spin motion-reduce:animate-none" : ""}`}
          />
        </button>
      </div>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setQuery("");
          setPicking(false);
          setOpen(next);
        }}
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              aria-label={t`Models`}
              className="mt-2 flex h-10 w-full items-center justify-between gap-2 rounded-lg border border-input bg-transparent px-2.5 text-start text-body text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <span className="min-w-0 truncate">{summary}</span>
              <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </button>
          }
        />
        <PopoverContent
          align="start"
          sideOffset={6}
          className="w-[min(360px,var(--available-width))] gap-0 overflow-hidden p-0 motion-reduce:animate-none"
        >
          <Command label={t`Models`} shouldFilter={false} loop>
            {showSearch ? (
              <ListSearchInput
                command
                query={query}
                setQuery={setQuery}
                label={t`Search models`}
                placeholder={t`Search`}
              />
            ) : null}
            <CommandList className="rk-scroll max-h-80">
              <CommandEmpty>
                <Trans>No matching models</Trans>
              </CommandEmpty>
              {query.trim() ? null : (
                <>
                  <CommandGroup>
                    {all && !picking ? (
                      <CommandItem value="hide-all" onSelect={() => setPicking(true)}>
                        <Trans>Hide all</Trans>
                      </CommandItem>
                    ) : (
                      <CommandItem
                        value="show-all"
                        onSelect={() => {
                          setPicking(false);
                          if (!all) save([]);
                        }}
                      >
                        <Trans>Show all</Trans>
                      </CommandItem>
                    )}
                  </CommandGroup>
                  <CommandSeparator />
                </>
              )}
              <CommandGroup>
                {visible.map((entry) => (
                  <CommandItem
                    key={entry.id}
                    value={entry.id}
                    data-checked={checked(entry.id)}
                    onSelect={() => toggle(entry.id)}
                  >
                    <span className="min-w-0 truncate">{entry.label}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {error ? <p className="mt-2 text-body text-destructive">{error}</p> : null}
    </div>
  );
}
