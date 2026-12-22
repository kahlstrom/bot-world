import { describe, expect, it, vi } from "vitest";
import { withNoUnhandledRejections } from "../../test/support/rejectionHelpers.ts";
import {
  DEFAULT_BOT_WORLD_SETTINGS,
  createTownLoader,
  createTownRevisionSync,
  fetchBuildLog,
  fetchOrganicSocial,
  fetchPersonas,
  fetchSettings,
  patchSettings,
  resetTown,
  saveTownSpec,
} from "./townClient.ts";
import { assignItemBot, placeRoom, resetFreeformTownSpec, stampRoom } from "./townEdits.ts";
import {
  BLANK_ORGANIC_TOWN_SPEC,
  DEFAULT_TOWN_SPEC,
  TownSpecValidationError,
  type FreeformTownSpec,
  type TownSpec,
} from "./townSpec.ts";

type AnyTownSpec = TownSpec | FreeformTownSpec;

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setupLoader(
  fetchImpl: typeof fetch,
  options?: {
    readonly onError?: (error: unknown) => void;
    readonly setTownSpec?: (spec: AnyTownSpec | null) => void;
    readonly setTownLoadWarning?: (visible: boolean) => void;
  },
) {
  const setTownSpec = vi.fn<(spec: AnyTownSpec | null) => void>(options?.setTownSpec);
  const setTownLoadWarning = vi.fn<(visible: boolean) => void>(options?.setTownLoadWarning);
  const loader = createTownLoader(
    { setTownSpec, setTownLoadWarning },
    {
      fetchImpl,
      ...(options?.onError !== undefined ? { onError: options.onError } : {}),
    },
  );
  return { loader, setTownSpec, setTownLoadWarning };
}

function createDeferredResponse(): {
  readonly promise: Promise<Response>;
  readonly resolve: (response: Response) => void;
} {
  let resolveFn: ((response: Response) => void) | undefined;
  const promise = new Promise<Response>((resolve) => {
    resolveFn = resolve;
  });
  return {
    promise,
    resolve: (response) => {
      resolveFn?.(response);
    },
  };
}

describe("createTownLoader", () => {
  it("fetches /api/town with cache no-store and applies a valid saved TownSpec", async () => {
    const savedSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ spec: savedSpec, source: "saved", error: null }));
    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(fetchSpy);

    const result = await loader.reloadTown();

    expect(fetchSpy).toHaveBeenCalledWith("/api/town", { cache: "no-store" });
    expect(result).toEqual({ kind: "saved", spec: savedSpec, warning: false });
    expect(setTownSpec).toHaveBeenCalledWith(savedSpec);
    expect(setTownLoadWarning).toHaveBeenCalledWith(false);
  });

  it.each([
    {
      name: "quiet default when no town file is saved",
      payload: { spec: null, source: "default", error: null },
      expectedWarning: false,
      forbiddenSnippet: null,
    },
    {
      name: "warning default when /api/town reports an error without retaining raw details",
      payload: {
        spec: null,
        source: "default",
        error: "Invalid JSON in town file: SECRET_RAW_FILE_SNIPPET",
      },
      expectedWarning: true,
      forbiddenSnippet: "SECRET_RAW_FILE_SNIPPET",
    },
    {
      name: "warning default when a returned spec fails TownSpec validation",
      payload: {
        spec: { cols: -5, rows: 0, rooms: [], pathTiles: [], outdoorDecor: [] },
        source: "saved",
        error: null,
      },
      expectedWarning: true,
      forbiddenSnippet: null,
    },
  ])("applies $name", async ({ payload, expectedWarning, forbiddenSnippet }) => {
    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(
      vi.fn<typeof fetch>().mockResolvedValue(makeJsonResponse(payload)),
    );

    const result = await loader.reloadTown();

    expect(result).toEqual({ kind: "default", spec: null, warning: expectedWarning });
    if (forbiddenSnippet !== null) {
      expect(JSON.stringify(result)).not.toContain(forbiddenSnippet);
    }
    expect(setTownSpec).toHaveBeenCalledWith(null);
    expect(setTownLoadWarning).toHaveBeenCalledWith(expectedWarning);
  });

  it("falls back to default without crashing on network errors, non-OK HTTP, invalid JSON, or malformed envelopes", async () => {
    const onError = vi.fn();
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(new Response("{not-json", { status: 200 }))
      .mockResolvedValueOnce(makeJsonResponse("plain text"))
      .mockResolvedValueOnce(makeJsonResponse({ spec: null, error: 42 }));

    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(fetchSpy, { onError });

    for (let i = 0; i < 5; i += 1) {
      expect(await loader.reloadTown()).toEqual({ kind: "default", spec: null, warning: false });
    }

    expect(onError).toHaveBeenCalledTimes(5);
    expect(setTownSpec).toHaveBeenCalledTimes(5);
    expect(setTownLoadWarning).toHaveBeenCalledTimes(5);
    for (let i = 1; i <= 5; i += 1) {
      expect(setTownSpec).toHaveBeenNthCalledWith(i, null);
      expect(setTownLoadWarning).toHaveBeenNthCalledWith(i, false);
    }
  });

  it("toggles warning state and swaps specs across successive reloads", async () => {
    const savedSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        makeJsonResponse({ spec: null, source: "default", error: "Malformed saved file" }),
      )
      .mockResolvedValueOnce(makeJsonResponse({ spec: savedSpec, source: "saved", error: null }))
      .mockResolvedValueOnce(makeJsonResponse({ spec: null, source: "default", error: null }));

    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(fetchSpy);

    expect(await loader.reloadTown()).toEqual({ kind: "default", spec: null, warning: true });
    expect(setTownSpec).toHaveBeenLastCalledWith(null);
    expect(setTownLoadWarning).toHaveBeenLastCalledWith(true);

    expect(await loader.reloadTown()).toEqual({ kind: "saved", spec: savedSpec, warning: false });
    expect(setTownSpec).toHaveBeenLastCalledWith(savedSpec);
    expect(setTownLoadWarning).toHaveBeenLastCalledWith(false);

    expect(await loader.reloadTown()).toEqual({ kind: "default", spec: null, warning: false });
    expect(setTownSpec).toHaveBeenLastCalledWith(null);
    expect(setTownLoadWarning).toHaveBeenLastCalledWith(false);
  });

  it("ignores stale responses when a newer reload finishes first", async () => {
    const oldSpec = placeRoom(DEFAULT_TOWN_SPEC(), "cafe", 1, 17);
    const newSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const firstDeferred = createDeferredResponse();
    const secondDeferred = createDeferredResponse();

    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => firstDeferred.promise)
      .mockImplementationOnce(() => secondDeferred.promise);

    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(fetchSpy);

    const firstPromise = loader.reloadTown();
    const secondPromise = loader.reloadTown();

    secondDeferred.resolve(makeJsonResponse({ spec: newSpec, source: "saved", error: null }));
    await secondPromise;

    firstDeferred.resolve(makeJsonResponse({ spec: oldSpec, source: "saved", error: null }));
    await firstPromise;

    expect(setTownSpec).toHaveBeenCalledTimes(1);
    expect(setTownSpec).toHaveBeenCalledWith(newSpec);
    expect(setTownLoadWarning).toHaveBeenCalledTimes(1);
    expect(setTownLoadWarning).toHaveBeenCalledWith(false);
  });

  it("falls back to default with warning if applying the loaded spec throws", async () => {
    const savedSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const onError = vi.fn();
    let shouldThrow = true;
    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(makeJsonResponse({ spec: savedSpec, source: "saved", error: null })),
      {
        onError,
        setTownSpec: () => {
          if (shouldThrow) {
            shouldThrow = false;
            throw new Error("Compile overlap");
          }
        },
      },
    );

    const result = await loader.reloadTown();
    expect(result).toEqual({ kind: "default", spec: null, warning: true });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(setTownSpec).toHaveBeenNthCalledWith(1, savedSpec);
    expect(setTownSpec).toHaveBeenNthCalledWith(2, null);
    expect(setTownLoadWarning).toHaveBeenLastCalledWith(true);
  });

  it("never rejects when fallback paths (onError, setTownSpec(null), or setTownLoadWarning) throw", async () => {
    const savedSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);

    await withNoUnhandledRejections(async (consoleErrorSpy) => {
      // 1. Throwing onError during apply fallback still resets to default and shows warning banner.
      const throwingOnError = vi.fn(() => {
        throw new Error("onError boom");
      });
      let failSavedSpecOnce = true;
      const case1 = setupLoader(
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(makeJsonResponse({ spec: savedSpec, source: "saved", error: null })),
        {
          onError: throwingOnError,
          setTownSpec: (spec) => {
            if (spec !== null && failSavedSpecOnce) {
              failSavedSpecOnce = false;
              throw new Error("Compile overlap");
            }
          },
        },
      );

      await expect(case1.loader.reloadTown()).resolves.toEqual({
        kind: "default",
        spec: null,
        warning: true,
      });
      expect(case1.setTownSpec).toHaveBeenNthCalledWith(1, savedSpec);
      expect(case1.setTownSpec).toHaveBeenNthCalledWith(2, null);
      expect(case1.setTownLoadWarning).toHaveBeenLastCalledWith(true);
      expect(consoleErrorSpy).toHaveBeenCalled();

      // 2. Throwing setTownSpec(null) in fallback still sets the warning banner without rejecting.
      const onError2 = vi.fn();
      const case2 = setupLoader(
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(makeJsonResponse({ spec: savedSpec, source: "saved", error: null })),
        {
          onError: onError2,
          setTownSpec: () => {
            throw new Error("Renderer broken");
          },
        },
      );

      await expect(case2.loader.reloadTown()).resolves.toEqual({
        kind: "default",
        spec: null,
        warning: true,
      });
      expect(onError2).toHaveBeenCalledTimes(2);
      expect(case2.setTownLoadWarning).toHaveBeenLastCalledWith(true);

      // 3. Throwing setTownLoadWarning(true) in fallback leaves default town in place without rejecting.
      const onError3 = vi.fn();
      const case3 = setupLoader(
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(makeJsonResponse({ spec: savedSpec, source: "saved", error: null })),
        {
          onError: onError3,
          setTownSpec: (spec) => {
            if (spec !== null) {
              throw new Error("Compile overlap");
            }
          },
          setTownLoadWarning: () => {
            throw new Error("Banner broken");
          },
        },
      );

      await expect(case3.loader.reloadTown()).resolves.toEqual({
        kind: "default",
        spec: null,
        warning: true,
      });
      expect(case3.setTownSpec).toHaveBeenNthCalledWith(2, null);
      expect(onError3).toHaveBeenCalledTimes(2);

      // 4. Throwing onError on non-OK HTTP response does not double-invoke onError or reject.
      const throwingFetchOnError = vi.fn(() => {
        throw new Error("fetch onError boom");
      });
      const case4 = setupLoader(
        vi.fn<typeof fetch>().mockResolvedValue(new Response("boom", { status: 500 })),
        { onError: throwingFetchOnError },
      );

      await expect(case4.loader.reloadTown()).resolves.toEqual({
        kind: "default",
        spec: null,
        warning: false,
      });
      expect(throwingFetchOnError).toHaveBeenCalledTimes(1);
      expect(case4.setTownSpec).toHaveBeenCalledWith(null);
    });
  });

  it("does not apply results after dispose", async () => {
    const savedSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const deferred = createDeferredResponse();
    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(
      vi.fn<typeof fetch>().mockImplementationOnce(() => deferred.promise),
    );

    const pending = loader.reloadTown();
    loader.dispose();
    deferred.resolve(makeJsonResponse({ spec: savedSpec, source: "saved", error: null }));
    await pending;

    await loader.reloadTown();
    expect(setTownSpec).not.toHaveBeenCalled();
    expect(setTownLoadWarning).not.toHaveBeenCalled();
  });
});

function expectTownPutCall(
  fetchSpy: ReturnType<typeof vi.fn<typeof fetch>>,
  expectedBody: unknown,
): void {
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const [url, init] = fetchSpy.mock.calls[0] ?? [];
  expect(url).toBe("/api/town");
  expect(init?.method).toBe("PUT");
  expect(init?.headers).toEqual({ "Content-Type": "application/json" });
  expect(JSON.parse(String(init?.body))).toEqual(expectedBody);
}

async function expectRejectsMalformed200Payloads(
  invoke: (fetchImpl: typeof fetch) => Promise<AnyTownSpec>,
): Promise<void> {
  const badPayloads: readonly Response[] = [
    new Response("{bad-json", { status: 200 }),
    makeJsonResponse({ ok: true }, 200),
    makeJsonResponse(
      { spec: { cols: -1, rows: 0, rooms: [], pathTiles: [], outdoorDecor: [] } },
      200,
    ),
  ];
  for (const response of badPayloads) {
    await expect(
      invoke(vi.fn<typeof fetch>().mockResolvedValue(response)),
    ).rejects.toThrow("Invalid server response");
  }
}

describe("saveTownSpec", () => {
  it("sends PUT /api/town with application/json { spec } and returns the validated saved spec", async () => {
    const edited = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ spec: edited, source: "saved", error: null }, 200));

    const saved = await saveTownSpec(edited, { fetchImpl: fetchSpy });

    expect(saved).toEqual(edited);
    expectTownPutCall(fetchSpy, { spec: edited });
  });

  it("surfaces the server error message on 4xx responses and falls back to HTTP status on non-JSON errors", async () => {
    const edited = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);

    const fetch422 = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        makeJsonResponse(
          { error: 'Town must include at least one "cafe" room' },
          422,
        ),
      );
    await expect(saveTownSpec(edited, { fetchImpl: fetch422 })).rejects.toThrow(
      'Town must include at least one "cafe" room',
    );

    const fetch400Plain = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Bad request text", { status: 400 }));
    await expect(saveTownSpec(edited, { fetchImpl: fetch400Plain })).rejects.toThrow(
      "Save failed (HTTP 400)",
    );
  });

  it("rejects invalid input before fetching and rejects malformed 200 payloads", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const invalidInput: TownSpec = {
      cols: 0,
      rows: 10,
      rooms: [],
      pathTiles: [],
      outdoorDecor: [],
    };
    await expect(saveTownSpec(invalidInput, { fetchImpl: fetchSpy })).rejects.toThrow(
      TownSpecValidationError,
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    const valid = DEFAULT_TOWN_SPEC();
    await expectRejectsMalformed200Payloads((fetchImpl) => saveTownSpec(valid, { fetchImpl }));
  });
});

describe("resetTown", () => {
  it("sends PUT /api/town with application/json { reset: true } and returns the validated default spec", async () => {
    const defaultSpec = DEFAULT_TOWN_SPEC();
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        makeJsonResponse({ spec: defaultSpec, source: "saved", error: null }, 200),
      );

    const resetSpec = await resetTown({ fetchImpl: fetchSpy });

    expect(resetSpec).toEqual(defaultSpec);
    expectTownPutCall(fetchSpy, { reset: true });
  });

  it("surfaces server error messages on 4xx/5xx responses and rejects malformed 200 payloads", async () => {
    const fetch400Json = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ error: "Reset failed on server" }, 400));
    await expect(resetTown({ fetchImpl: fetch400Json })).rejects.toThrow("Reset failed on server");

    const fetch500Plain = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Internal error", { status: 500 }));
    await expect(resetTown({ fetchImpl: fetch500Plain })).rejects.toThrow(
      "Reset failed (HTTP 500)",
    );

    await expectRejectsMalformed200Payloads((fetchImpl) => resetTown({ fetchImpl }));
  });
});

describe("Schema 4 FreeformTownSpec client support", () => {
  it("loads, saves, and resets Schema 4 FreeformTownSpec payloads including item assignedBotId", async () => {
    const stamped = stampRoom(resetFreeformTownSpec(), "library", 1, 17);
    const desk = stamped.items.find((item) => item.kind === "desk");
    expect(desk).toBeDefined();
    const withAssignment =
      desk !== undefined ? assignItemBot(stamped, desk.id, "bot-synth-worker") : stamped;

    const loadFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ spec: withAssignment, source: "saved", error: null }));
    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(loadFetch);

    const loaded = await loader.reloadTown();
    expect(loaded).toEqual({ kind: "saved", spec: withAssignment, warning: false });
    expect(setTownSpec).toHaveBeenCalledWith(withAssignment);
    expect(setTownLoadWarning).toHaveBeenCalledWith(false);

    const saveFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ spec: withAssignment, source: "saved", error: null }));
    const saved = await saveTownSpec(withAssignment, { fetchImpl: saveFetch });
    expect(saved).toEqual(withAssignment);
    expectTownPutCall(saveFetch, { spec: withAssignment });

    const defaultFreeform = resetFreeformTownSpec();
    const resetFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ spec: defaultFreeform, source: "saved", error: null }));
    const resetResult = await resetTown({ fetchImpl: resetFetch });
    expect(resetResult).toEqual(defaultFreeform);
    expectTownPutCall(resetFetch, { reset: true });
  });

  it("loads a blank 24x24 organic grass town cleanly and preserves organic error fallback spec", async () => {
    const blank = BLANK_ORGANIC_TOWN_SPEC();
    const cleanFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ spec: blank, source: "default", error: null }));
    const clean = setupLoader(cleanFetch);
    expect(await clean.loader.reloadTown()).toEqual({ kind: "saved", spec: blank, warning: false });
    expect(clean.setTownSpec).toHaveBeenCalledWith(blank);
    expect(clean.setTownLoadWarning).toHaveBeenCalledWith(false);

    const errorFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        makeJsonResponse({ spec: blank, source: "default", error: "Malformed organic file" }),
      );
    const fallback = setupLoader(errorFetch);
    expect(await fallback.loader.reloadTown()).toEqual({
      kind: "default",
      spec: blank,
      warning: true,
    });
    expect(fallback.setTownSpec).toHaveBeenCalledWith(blank);
    expect(fallback.setTownLoadWarning).toHaveBeenCalledWith(true);
  });
});

describe("createTownRevisionSync and live reload deferral", () => {
  it("baselines the first revision without reloading, triggers on revision changes, and defers during active Edit Map sessions", () => {
    const sync = createTownRevisionSync();

    // Missing or invalid revisions are ignored.
    expect(sync.observeRevision(undefined, false)).toBe(false);
    expect(sync.observeRevision(-1, false)).toBe(false);
    expect(sync.getState()).toEqual({
      appliedRevision: null,
      latestRevision: null,
      reloadPending: false,
    });

    // First valid revision sets baseline (startup reloadTown handles initial load).
    expect(sync.observeRevision(0, false)).toBe(false);
    expect(sync.observeRevision(0, false)).toBe(false);
    expect(sync.shouldReloadOnEditExit()).toBe(false);

    // Revision increments while not editing -> triggers live reload immediately.
    expect(sync.observeRevision(1, false)).toBe(true);
    expect(sync.getState()).toEqual({
      appliedRevision: 0,
      latestRevision: 1,
      reloadPending: true,
    });

    // Once reload succeeds for revision 1, pending clears.
    sync.markReloadApplied(1);
    expect(sync.observeRevision(1, false)).toBe(false);
    expect(sync.shouldReloadOnEditExit()).toBe(false);

    // Revision changes while Edit Map is active -> deferred without disrupting editing.
    expect(sync.observeRevision(2, true)).toBe(false);
    expect(sync.observeRevision(3, true)).toBe(false);
    expect(sync.shouldReloadOnEditExit()).toBe(true);
    expect(sync.getState()).toEqual({
      appliedRevision: 1,
      latestRevision: 3,
      reloadPending: true,
    });

    // Exiting Edit Map triggers reload; if a newer revision arrived mid-reload, pending stays true.
    sync.markReloadApplied(2);
    expect(sync.getState().reloadPending).toBe(true);
    expect(sync.observeRevision(3, false)).toBe(true);
    sync.markReloadApplied(3);
    expect(sync.getState()).toEqual({
      appliedRevision: 3,
      latestRevision: 3,
      reloadPending: false,
    });

    // Explicit deferral keeps retry pending on next non-edit poll.
    sync.markReloadDeferred();
    expect(sync.shouldReloadOnEditExit()).toBe(true);
    expect(sync.observeRevision(3, false)).toBe(true);
  });

  it("defers live town reloads when Edit Map opens mid-flight and preserves current town on transient fetch errors", async () => {
    const editedSpec = stampRoom(BLANK_ORGANIC_TOWN_SPEC(), "cafe", 2, 2);
    let editActive = false;
    const setTownSpec = vi.fn<(spec: AnyTownSpec | null) => void>();
    const setTownLoadWarning = vi.fn<(visible: boolean) => void>();
    const onError = vi.fn();

    const deferred = createDeferredResponse();
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => deferred.promise)
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce(makeJsonResponse({ spec: editedSpec, source: "saved", error: null }));

    const loader = createTownLoader(
      { setTownSpec, setTownLoadWarning },
      {
        fetchImpl: fetchSpy,
        onError,
        shouldApply: () => !editActive,
      },
    );

    // 1. Live reload starts while not editing, then user enters Edit Map before response arrives.
    const inFlight = loader.reloadTownLive();
    editActive = true;
    deferred.resolve(makeJsonResponse({ spec: editedSpec, source: "saved", error: null }));
    expect(await inFlight).toEqual({ status: "deferred" });
    expect(setTownSpec).not.toHaveBeenCalled();

    // 2. While Edit Map is active, reloadTownLive immediately defers without fetching.
    expect(await loader.reloadTownLive()).toEqual({ status: "deferred" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 3. Edit Map closes, transient fetch error preserves current town instead of resetting to default.
    editActive = false;
    expect(await loader.reloadTownLive()).toEqual({ status: "failed" });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(setTownSpec).not.toHaveBeenCalled();

    // 4. Subsequent live reload succeeds and applies cleanly.
    expect(await loader.reloadTownLive()).toEqual({
      status: "applied",
      result: { kind: "saved", spec: editedSpec, warning: false },
    });
    expect(setTownSpec).toHaveBeenCalledTimes(1);
    expect(setTownSpec).toHaveBeenCalledWith(editedSpec);
    expect(setTownLoadWarning).toHaveBeenCalledWith(false);
  });
});

describe("fetchPersonas and fetchBuildLog", () => {
  it("fetches and parses /api/personas and returns { ok: false } without throwing on failures", async () => {
    const validPayload = {
      "bot-alpha": {
        title: "Town Architect",
        bio: "Loves plazas and quiet corners.",
        criteria: "Prioritizes clear walkways.",
        updatedAt: 1_760_000_000_000,
      },
    };
    const okFetch = vi.fn<typeof fetch>().mockResolvedValue(makeJsonResponse(validPayload));
    const okResult = await fetchPersonas({ fetchImpl: okFetch });
    expect(okFetch).toHaveBeenCalledWith("/api/personas", { cache: "no-store" });
    expect(okResult.ok).toBe(true);
    if (okResult.ok) {
      expect(okResult.personas.get("bot-alpha")).toEqual(validPayload["bot-alpha"]);
    }

    // Empty personas map in classic mode parses cleanly.
    const emptyFetch = vi.fn<typeof fetch>().mockResolvedValue(makeJsonResponse({}));
    const emptyRes = await fetchPersonas({ fetchImpl: emptyFetch });
    expect(emptyRes.ok).toBe(true);
    if (emptyRes.ok) {
      expect(emptyRes.personas.size).toBe(0);
    }

    const onError = vi.fn();
    const badFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("err", { status: 500 }))
      .mockResolvedValueOnce(makeJsonResponse(["not-an-object"]))
      .mockResolvedValueOnce(makeJsonResponse({ "bot-a": { title: "", bio: "b", criteria: "c", updatedAt: 1 } }));

    expect(await fetchPersonas({ fetchImpl: badFetch, onError })).toEqual({ ok: false });
    expect(await fetchPersonas({ fetchImpl: badFetch, onError })).toEqual({ ok: false });
    expect(await fetchPersonas({ fetchImpl: badFetch, onError })).toEqual({ ok: false });
    expect(onError).toHaveBeenCalledTimes(3);
  });

  it("fetches and parses /api/build-log with limit and returns { ok: false } without throwing on failures", async () => {
    const entries = [
      {
        id: "entry-1",
        timestamp: 1_760_000_000_000,
        botId: "bot-alpha",
        action: "place-item",
        summary: "Placed desk at (2, 3)",
        reason: "Need a workspace",
        revision: 1,
      },
    ];
    const okFetch = vi.fn<typeof fetch>().mockResolvedValue(makeJsonResponse(entries));
    const okResult = await fetchBuildLog({ fetchImpl: okFetch, limit: 25 });
    expect(okFetch).toHaveBeenCalledWith("/api/build-log?limit=25", { cache: "no-store" });
    expect(okResult).toEqual({ ok: true, entries });

    // Empty build log in classic mode parses cleanly.
    const emptyLogFetch = vi.fn<typeof fetch>().mockResolvedValue(makeJsonResponse([]));
    expect(await fetchBuildLog({ fetchImpl: emptyLogFetch })).toEqual({ ok: true, entries: [] });

    const onError = vi.fn();
    const badFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response("boom", { status: 503 }))
      .mockResolvedValueOnce(makeJsonResponse({ not: "an-array" }))
      .mockResolvedValueOnce(makeJsonResponse([{ id: "e", timestamp: -5, botId: "b", action: "a", summary: "s" }]));

    expect(await fetchBuildLog({ fetchImpl: badFetch, onError })).toEqual({ ok: false });
    expect(await fetchBuildLog({ fetchImpl: badFetch, onError })).toEqual({ ok: false });
    expect(await fetchBuildLog({ fetchImpl: badFetch, onError })).toEqual({ ok: false });
    expect(await fetchBuildLog({ fetchImpl: badFetch, onError })).toEqual({ ok: false });
    expect(onError).toHaveBeenCalledTimes(4);
  });
});

describe("fetchOrganicSocial", () => {
  const validSocialPayload = {
    mode: "organic" as const,
    generatedAt: 1_760_000_000_000,
    dailyBudget: {
      dateKey: "2026-12-21",
      dailyCap: 3,
      usedToday: 1,
      remainingToday: 2,
      lastEncounterAt: 1_759_999_990_000,
      capReached: false,
    },
    bulletinPins: [
      {
        id: "pin-1",
        createdAt: 1_759_999_990_000,
        authorBotId: "bot-alpha",
        regionLabel: "Park",
        text: "Coffee meetup at dusk!",
      },
    ],
    encounters: [
      {
        id: "enc-1",
        timestamp: 1_759_999_990_000,
        regionLabel: "Park",
        participantIds: ["bot-alpha", "bot-beta"],
        lines: [
          { botId: "bot-alpha", text: "Lovely fountain work today." },
          { botId: "bot-beta", text: "Thanks! Let's add benches." },
        ],
        trace: { type: "pin", pinId: "pin-1", count: 1, active: true },
      },
      {
        id: "enc-2",
        timestamp: 1_759_999_995_000,
        participantIds: ["bot-alpha", "bot-beta"],
        lines: [{ botId: "bot-beta", text: "Passing the lantern." }],
        trace: "passed lantern",
      },
    ],
    artifacts: [
      {
        id: "art-1",
        name: "Brass Compass",
        holderBotId: "bot-beta",
        history: [
          {
            timestamp: 1_759_999_995_000,
            botId: "bot-beta",
            note: "Found near the park fountain",
          },
        ],
      },
    ],
    gatherings: [
      {
        id: "gath-1",
        createdAt: 1_759_999_900_000,
        expiresAt: 1_760_003_600_000,
        hostBotId: "bot-alpha",
        regionLabel: "Park",
        title: "Tea in the Park",
        invitedBotIds: ["bot-beta"],
      },
    ],
    relationshipTags: [
      {
        id: "tag-1",
        pairKey: "bot-alpha::bot-beta",
        botIds: ["bot-alpha", "bot-beta"] as const,
        tag: "fellow town planners",
        updatedAt: 1_759_999_990_000,
      },
    ],
  };

  it("fetches and parses /api/organic/social with optional limit query param", async () => {
    const okFetch = vi.fn<typeof fetch>().mockResolvedValue(makeJsonResponse(validSocialPayload));
    const result = await fetchOrganicSocial({ fetchImpl: okFetch });

    expect(okFetch).toHaveBeenCalledWith("/api/organic/social", { cache: "no-store" });
    expect(result).toEqual({ ok: true, overview: validSocialPayload });

    const limitedFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        makeJsonResponse({
          ...validSocialPayload,
          dailyBudget: { ...validSocialPayload.dailyBudget, lastEncounterAt: null },
          bulletinPins: [],
          encounters: [],
          artifacts: [],
          gatherings: [],
          relationshipTags: [],
        }),
      );
    const limitedResult = await fetchOrganicSocial({ fetchImpl: limitedFetch, limit: 10 });
    expect(limitedFetch).toHaveBeenCalledWith("/api/organic/social?limit=10", { cache: "no-store" });
    expect(limitedResult.ok).toBe(true);
    if (limitedResult.ok) {
      expect(limitedResult.overview.dailyBudget.lastEncounterAt).toBeNull();
      expect(limitedResult.overview.encounters).toEqual([]);
    }
  });

  it("returns { ok: false } and reports onError on HTTP, network, or schema errors", async () => {
    const onError = vi.fn();
    const badFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(new Response("classic mode", { status: 404 }))
      .mockResolvedValueOnce(makeJsonResponse({ ...validSocialPayload, mode: "classic" }))
      .mockResolvedValueOnce(
        makeJsonResponse({
          ...validSocialPayload,
          dailyBudget: { ...validSocialPayload.dailyBudget, capReached: "yes" },
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          ...validSocialPayload,
          encounters: [{ id: "e", timestamp: 1, participantIds: ["a"], lines: [{ botId: "", text: "hi" }] }],
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          ...validSocialPayload,
          relationshipTags: [
            { id: "t", pairKey: "a::b", botIds: ["only-one"], tag: "buds", updatedAt: 1 },
          ],
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          ...validSocialPayload,
          artifacts: [{ id: "a", name: "Bell", holderBotId: "bot-a", history: "bad" }],
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          ...validSocialPayload,
          gatherings: [{ id: "g", createdAt: 1, expiresAt: -1, hostBotId: "a", regionLabel: "Park", title: "Hi", invitedBotIds: [] }],
        }),
      );

    for (let i = 0; i < 8; i += 1) {
      expect(await fetchOrganicSocial({ fetchImpl: badFetch, onError })).toEqual({ ok: false });
    }
    expect(onError).toHaveBeenCalledTimes(8);
  });
});

describe("default globalThis.fetch receiver binding", () => {
  it("invokes globalThis.fetch with globalThis receiver (never an options object) across all client helpers", async () => {
    const defaultSpec = DEFAULT_TOWN_SPEC();
    const emptyOrganicSocial = {
      mode: "organic" as const,
      generatedAt: 1_760_000_000_000,
      dailyBudget: {
        dateKey: "2026-12-21",
        dailyCap: 3,
        usedToday: 0,
        remainingToday: 3,
        lastEncounterAt: null,
        capReached: false,
      },
      bulletinPins: [],
      encounters: [],
      artifacts: [],
      gatherings: [],
      relationshipTags: [],
    };
    const calls: { readonly receiver: unknown; readonly url: string }[] = [];

    const strictWindowFetch: typeof fetch = async function (this: unknown, input) {
      if (this !== globalThis && this !== undefined) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ receiver: this, url });

      if (url === "/api/town") {
        return makeJsonResponse({ spec: defaultSpec, source: "saved", error: null });
      }
      if (url === "/api/personas") {
        return makeJsonResponse({});
      }
      if (url.startsWith("/api/build-log")) {
        return makeJsonResponse([]);
      }
      if (url.startsWith("/api/organic/social")) {
        return makeJsonResponse(emptyOrganicSocial);
      }
      if (url === "/api/settings") {
        return makeJsonResponse(DEFAULT_BOT_WORLD_SETTINGS);
      }
      return new Response("Not found", { status: 404 });
    };

    vi.stubGlobal("fetch", strictWindowFetch);
    try {
      const onError = vi.fn();
      const setTownSpec = vi.fn<(spec: AnyTownSpec | null) => void>();
      const setTownLoadWarning = vi.fn<(visible: boolean) => void>();
      const loader = createTownLoader({ setTownSpec, setTownLoadWarning }, { onError });

      const loaded = await loader.reloadTown();
      expect(loaded).toEqual({ kind: "saved", spec: defaultSpec, warning: false });

      const liveLoaded = await loader.reloadTownLive();
      expect(liveLoaded).toEqual({
        status: "applied",
        result: { kind: "saved", spec: defaultSpec, warning: false },
      });

      const saved = await saveTownSpec(defaultSpec);
      expect(saved).toEqual(defaultSpec);

      const reset = await resetTown();
      expect(reset).toEqual(defaultSpec);

      const personas = await fetchPersonas({ onError });
      expect(personas.ok).toBe(true);

      const buildLog = await fetchBuildLog({ onError });
      expect(buildLog).toEqual({ ok: true, entries: [] });

      const organicSocial = await fetchOrganicSocial({ onError });
      expect(organicSocial).toEqual({ ok: true, overview: emptyOrganicSocial });

      const explicitNativeFetch = await fetchOrganicSocial({
        fetchImpl: globalThis.fetch,
        onError,
      });
      expect(explicitNativeFetch).toEqual({ ok: true, overview: emptyOrganicSocial });

      const loadedSettings = await fetchSettings({ onError });
      expect(loadedSettings).toEqual({ ok: true, settings: DEFAULT_BOT_WORLD_SETTINGS });

      const patchedSettings = await patchSettings({ social: { dailyCap: 12 } });
      expect(patchedSettings).toEqual(DEFAULT_BOT_WORLD_SETTINGS);

      expect(onError).not.toHaveBeenCalled();
      expect(calls).toHaveLength(10);
      for (const call of calls) {
        expect(call.receiver).toBe(globalThis);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("fetchSettings and patchSettings", () => {
  const validSettings = {
    providers: {
      grok: true,
      orca: true,
      openbot: false,
      hermes: true,
    },
    social: {
      dailyCap: 24,
    },
    hud: {
      showWorldLog: true,
      showTownSocial: false,
    },
  };

  it("fetches and validates GET /api/settings", async () => {
    const okFetch = vi.fn<typeof fetch>().mockResolvedValue(makeJsonResponse(validSettings));
    const result = await fetchSettings({ fetchImpl: okFetch });

    expect(okFetch).toHaveBeenCalledWith("/api/settings", { cache: "no-store" });
    expect(result).toEqual({ ok: true, settings: validSettings });

    // Boundary dailyCap values 0 and 288 are accepted.
    const boundaryFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeJsonResponse({ ...validSettings, social: { dailyCap: 0 } }))
      .mockResolvedValueOnce(makeJsonResponse({ ...validSettings, social: { dailyCap: 288 } }));
    expect(await fetchSettings({ fetchImpl: boundaryFetch })).toEqual({
      ok: true,
      settings: { ...validSettings, social: { dailyCap: 0 } },
    });
    expect(await fetchSettings({ fetchImpl: boundaryFetch })).toEqual({
      ok: true,
      settings: { ...validSettings, social: { dailyCap: 288 } },
    });
  });

  it("returns { ok: false } and reports onError on HTTP, network, or malformed settings responses", async () => {
    const onError = vi.fn();
    const badFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(makeJsonResponse(null))
      .mockResolvedValueOnce(makeJsonResponse({ ...validSettings, providers: "bad" }))
      .mockResolvedValueOnce(
        makeJsonResponse({
          ...validSettings,
          providers: { ...validSettings.providers, orca: "yes" },
        }),
      )
      .mockResolvedValueOnce(makeJsonResponse({ ...validSettings, social: { dailyCap: -1 } }))
      .mockResolvedValueOnce(makeJsonResponse({ ...validSettings, social: { dailyCap: 289 } }))
      .mockResolvedValueOnce(makeJsonResponse({ ...validSettings, social: { dailyCap: 1.5 } }))
      .mockResolvedValueOnce(
        makeJsonResponse({
          ...validSettings,
          hud: { showWorldLog: false, showTownSocial: 1 },
        }),
      );

    for (let i = 0; i < 9; i += 1) {
      expect(await fetchSettings({ fetchImpl: badFetch, onError })).toEqual({ ok: false });
    }
    expect(onError).toHaveBeenCalledTimes(9);
  });

  it("sends PATCH /api/settings with JSON body and returns validated settings", async () => {
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(makeJsonResponse(validSettings));
    const patch = {
      providers: { orca: true },
      social: { dailyCap: 24 },
      hud: { showWorldLog: true },
    };

    const result = await patchSettings(patch, { fetchImpl: fetchSpy });

    expect(result).toEqual(validSettings);
    expect(fetchSpy).toHaveBeenCalledWith("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
  });

  it("surfaces server error messages and rejects invalid responses from PATCH /api/settings", async () => {
    const jsonErrorFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ error: "Invalid dailyCap" }, 400));
    await expect(
      patchSettings({ social: { dailyCap: 999 } }, { fetchImpl: jsonErrorFetch }),
    ).rejects.toThrow("Invalid dailyCap");

    const plainErrorFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Server error", { status: 503 }));
    await expect(
      patchSettings({ hud: { showWorldLog: true } }, { fetchImpl: plainErrorFetch }),
    ).rejects.toThrow("Settings update failed (HTTP 503)");

    const badJsonFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("not-json", { status: 200 }));
    await expect(
      patchSettings({ hud: { showWorldLog: true } }, { fetchImpl: badJsonFetch }),
    ).rejects.toThrow("Invalid server response");

    const invalidShapeFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ ...validSettings, social: { dailyCap: 500 } }));
    await expect(
      patchSettings({ social: { dailyCap: 12 } }, { fetchImpl: invalidShapeFetch }),
    ).rejects.toThrow("Invalid server response");
  });
});
